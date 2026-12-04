/**
 * The checks every tool gets, applied once where tools are registered, so a
 * tool added later can't forget one:
 *
 *   1. scope     the connected app was granted the tool's scope (403 if not)
 *   2. confirm   a destructive tool must be confirmation-guarded, or the
 *                server refuses to start (checked at registration, not at call)
 *   3. limit     a tool that isn't read-only spends one of the user's writes
 *   4. audit     who called which tool, when, and how it ended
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
  /** Stores one audit entry (in the background). */
  audit: (tool: string, outcome: AuditOutcome, durationMs: number) => void;
};

/** How a tool call ended, for the audit log. Never the content itself. */
export function outcomeOf(result: unknown): AuditOutcome {
  const r = result as { isError?: boolean; resultType?: string; structuredContent?: { confirmation_required?: boolean }; content?: { text?: string }[] };
  if (r?.resultType === "input_required" || r?.structuredContent?.confirmation_required === true) return "confirmation_requested";
  if (r?.isError === true) {
    const text = r.content?.[0]?.text ?? "";
    return /^(Forbidden|Refused|Rate limit)/.test(text) ? "refused" : "error";
  }
  return "ok";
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

    return register(name, config, async (...args: unknown[]) => {
      const started = Date.now();
      let result: unknown;
      if (!deps.grantedScopes.has(scope)) {
        result = toolError(
          `Forbidden (403): ${name} needs the ${scope} permission, and this connection wasn't granted it. ` +
            "Tell the user to reconnect the app and approve that permission.",
        );
      } else {
        const limit = readOnly ? null : await deps.hitRateLimit();
        result = limit !== null && !limit.allowed ? rateLimited(limit.retryAfterSeconds) : await callback(...args);
      }
      deps.audit(name, outcomeOf(result), Date.now() - started);
      return result;
    });
  };
  server.registerTool = guarded as unknown as McpServer["registerTool"];
}

export { recordAudit };
