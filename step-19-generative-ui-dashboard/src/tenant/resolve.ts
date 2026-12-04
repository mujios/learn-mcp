import { isSafeId } from "../auth/identity";
import { findMembership } from "../auth/membership";
import { ORG_CLAIM } from "../auth/options";
import type { TenantContext } from "./context";
import { findPlacement } from "./router";
import { logLine } from "../security/redact";

export type Resolution =
  | { ok: true; ctx: TenantContext }
  | { ok: false; status: 403 | 503; message: string };

/**
 * Builds the tenant context for one request, from a token whose signature,
 * issuer, audience and expiry have already been checked.
 *
 * Membership decides WHICH company's data a call may touch; the role decides
 * WHAT it may do there. Both are read from the database on every request, so
 * a removed member is refused, and a demoted admin loses admin tools, on
 * their very next call, even though their token is still valid.
 */
export async function resolveTenant(env: Env, claims: Record<string, unknown>): Promise<Resolution> {
  const userId = claims.sub;
  const orgId = claims[ORG_CLAIM];
  if (!isSafeId(userId) || !isSafeId(orgId)) {
    return { ok: false, status: 403, message: "This token was not issued for a company. Reconnect and choose a company." };
  }

  const membership = await findMembership(env.AUTH_DB, userId, orgId);
  if (membership === null) {
    return {
      ok: false,
      status: 403,
      message: "You are no longer a member of this company. Ask an admin, or reconnect and choose another company.",
    };
  }

  let placement;
  try {
    placement = await findPlacement(env, orgId);
  } catch (error) {
    // Fail closed: if we can't tell where the company's data lives, don't guess.
    logLine("error", "tenant placement failed", { error: (error as Error).message });
    return { ok: false, status: 503, message: "The server can't reach your company's data right now. Try again shortly." };
  }

  return {
    ok: true,
    ctx: {
      orgId,
      userId,
      companyName: membership.companyName,
      role: membership.role,
      tier: placement.tier,
      database: placement.database,
      requestId: crypto.randomUUID(),
    },
  };
}
