/**
 * Reaching the caller's own UserState, and the per-user rate limit on writes.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { type TenantContext, tenantObjectName } from "../tenant/context";
import { toolError } from "../tools/results";
import { RATE_LIMIT, type RateCheck } from "./user-state";

/**
 * The signed-in user's object. Its name comes ONLY from the verified tenant
 * context (org:<orgId>:user:<userId>), never from tool input: a name built
 * from an argument would let anyone open anyone's draft. The company is in
 * the name, so the same person in two companies has two separate objects.
 */
export function userStateFor(env: Env, ctx: Pick<TenantContext, "orgId" | "userId">) {
  return env.USER_STATE.getByName(tenantObjectName(ctx));
}

export function rateLimited(retryAfterSeconds: number) {
  return toolError(
    `Rate limit: at most ${RATE_LIMIT.max} changes per user per minute, and this user has reached it. ` +
      `Nothing was done. Wait ${retryAfterSeconds} second(s), then try again; reading data still works meanwhile.`,
  );
}

// The tool callback's real type depends on each tool's schema; this wrapper
// only passes the arguments through, so it treats them as opaque.
type AnyCallback = (...args: unknown[]) => unknown;

/**
 * Makes every tool registered on `server` from now on that is NOT marked
 * read-only check the user's rate limit before it runs. Done at registration,
 * so a write tool added later can't forget the check. Read-only tools are
 * never limited.
 */
export function limitWriteTools(server: McpServer, check: () => Promise<RateCheck>): void {
  const register = server.registerTool.bind(server) as (name: string, config: unknown, callback: AnyCallback) => unknown;
  const guarded = (name: string, config: { annotations?: { readOnlyHint?: boolean } }, callback: AnyCallback) => {
    if (config.annotations?.readOnlyHint === true) return register(name, config, callback);
    return register(name, config, async (...args: unknown[]) => {
      const result = await check();
      if (!result.allowed) return rateLimited(result.retryAfterSeconds);
      return callback(...args);
    });
  };
  server.registerTool = guarded as unknown as McpServer["registerTool"];
}
