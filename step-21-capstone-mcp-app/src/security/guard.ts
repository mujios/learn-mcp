/**
 * The checks every tool gets, applied once where tools are registered, so a
 * tool added later can't forget one:
 *
 *   1. scope     the connected app was granted the tool's scope (403 if not)
 *   2. confirm   a destructive tool must be confirmation-guarded, or the
 *                server refuses to start (checked at registration, not at call)
 *   3. plan      the company's monthly allowance on its plan (step 20)
 *   4. limit     a tool that isn't read-only spends one of the user's writes
 *   5. audit     who called which tool, when, and how it ended
 *   6. observe   one structured log line and one trace span per call (step 17)
 *
 * The role checks stay inside the tools (and in row-level security below
 * them): two independent guards for every rule that matters.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import type { TenantContext } from "../tenant/context";
import { toolError } from "../tools/results";
import type { RateCheck } from "../state/user-state";
import { rateLimited } from "../state/access";
import { type AuditOutcome, recordAudit } from "./audit";
import { CONFIRMED } from "./confirm";
import { scopeForTool } from "./scopes";
import { logLine } from "./redact";
import { errorTypeOf, inSpan } from "../observability/trace";

type ToolConfig = { annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } };
// The callback's real type depends on each tool's schema; the guard only
// passes the arguments through, so it treats them as opaque.
type AnyCallback = ((...args: unknown[]) => unknown) & { [CONFIRMED]?: boolean };

export type GuardDeps = {
  ctx: TenantContext;
  /** Scopes on this request's verified access token. */
  grantedScopes: ReadonlySet<string>;
  /** Spends one write from the user's per-minute allowance. */
  hitRateLimit: () => Promise<RateCheck>;
  /** Spends one of the company's monthly tool calls; returns the refusal to send, or null (step 20). */
  checkPlan: (tool: string) => Promise<unknown | null>;
  /** Stores one audit entry (in the background). */
  audit: (tool: string, outcome: AuditOutcome, durationMs: number) => void;
};

/** How a tool call ended, for the audit log. Never the content itself. */
export function outcomeOf(result: unknown): AuditOutcome {
  const r = result as { isError?: boolean; resultType?: string; structuredContent?: { confirmation_required?: boolean }; content?: { text?: string }[] };
  if (r?.resultType === "input_required" || r?.structuredContent?.confirmation_required === true) return "confirmation_requested";
  if (r?.isError === true) {
    const text = r.content?.[0]?.text ?? "";
    return /^(Forbidden|Refused|Rate limit|Plan limit)/.test(text) ? "refused" : "error";
  }
  return "ok";
}

/**
 * Why a call failed, as a short fixed label for logs and dashboards (count
 * them, alert on them). Null when it didn't fail. Never the message text.
 */
export function errorTypeOfResult(result: unknown): string | null {
  const r = result as { isError?: boolean; content?: { text?: string }[] };
  if (r?.isError !== true) return null;
  const text = r.content?.[0]?.text ?? "";
  if (text.startsWith("Forbidden")) return "forbidden";
  if (text.startsWith("Rate limit")) return "rate_limited";
  if (text.startsWith("Plan limit")) return "plan_limit";
  if (text.startsWith("Refused")) return "refused";
  return "tool_error";
}

export function guardTools(server: McpServer, deps: GuardDeps): void {
  const register = server.registerTool.bind(server) as (name: string, config: unknown, callback: AnyCallback) => unknown;

  const guarded = (name: string, config: ToolConfig, callback: AnyCallback) => {
    const readOnly = config.annotations?.readOnlyHint === true;
    if (config.annotations?.destructiveHint === true && callback[CONFIRMED] !== true) {
      // A programming error, caught by every test run: fail loudly, never serve it.
      throw new Error(`${name} is destructive but isn't wrapped in a confirmation (src/security/confirm.ts)`);
    }
    const scope = scopeForTool(name, readOnly);

    // Directory review (step 20) wants annotations.title on every tool: copied from the tool's title.
    const withTitle = config as ToolConfig & { title?: string };
    const listed = withTitle.title === undefined ? config : { ...config, annotations: { title: withTitle.title, ...config.annotations } };
    return register(name, listed, async (...args: unknown[]) =>
      inSpan(`tool ${name}`, { "mcp.tool": name, "org.id": deps.ctx.orgId, "user.id": deps.ctx.userId, "request.id": deps.ctx.requestId }, async () => {
        const started = Date.now();
        let result: unknown;
        let errorType: string | null = null;
        try {
          if (!deps.grantedScopes.has(scope)) {
            result = toolError(
              `Forbidden (403): ${name} needs the ${scope} permission, and this connection wasn't granted it. ` +
                "Tell the user to reconnect the app and approve that permission.",
            );
          } else {
            const overPlan = await deps.checkPlan(name);
            if (overPlan !== null) {
              result = overPlan;
            } else {
              const limit = readOnly ? null : await deps.hitRateLimit();
              result = limit !== null && !limit.allowed ? rateLimited(limit.retryAfterSeconds) : await callback(...args);
            }
          }
          errorType = errorTypeOfResult(result);
          return result;
        } catch (error) {
          // The SDK turns a throw into an error result; log it here first, by type only.
          errorType = `exception:${errorTypeOf(error)}`;
          throw error;
        } finally {
          const durationMs = Date.now() - started;
          const outcome = errorType?.startsWith("exception:") ? "error" : outcomeOf(result);
          // One line per tool call: IDs, timing and outcome. Never arguments or results.
          logLine(errorType === null || errorType === "refused" || errorType === "forbidden" || errorType === "plan_limit" ? "info" : "warn", "tool call", {
            tool: name,
            orgId: deps.ctx.orgId,
            userId: deps.ctx.userId,
            requestId: deps.ctx.requestId,
            durationMs,
            outcome,
            errorType,
          });
          deps.audit(name, outcome, durationMs);
        }
      }),
    );
  };
  server.registerTool = guarded as unknown as McpServer["registerTool"];
}

export { recordAudit };
