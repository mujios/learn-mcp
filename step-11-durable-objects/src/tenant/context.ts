import { isSafeId } from "../auth/identity";
import { ROLES, type Role } from "../auth/options";

/** The tiers a company can be on. See TENANCY.md for why there are two. */
export const TIERS = ["shared", "enterprise"] as const;
export type Tier = (typeof TIERS)[number];

/** The shared database, and the dedicated databases the tenant router may send a company to. */
export const SHARED_DATABASE = "HYPERDRIVE";
export const DEDICATED_DATABASES = ["HYPERDRIVE_ENTERPRISE_1"] as const;
export type DatabaseBinding = typeof SHARED_DATABASE | (typeof DEDICATED_DATABASES)[number];

export function isDedicatedDatabase(value: unknown): value is (typeof DEDICATED_DATABASES)[number] {
  return (DEDICATED_DATABASES as readonly unknown[]).includes(value);
}

/**
 * Everything a handler may know about the caller, resolved ONCE per request
 * (src/tenant/resolve.ts) from the verified token plus fresh lookups:
 *   orgId, userId   from the token (the company was chosen when connecting)
 *   role            from the membership table, on every request
 *   tier, database  from the tenants directory (cached briefly in KV)
 *   requestId       new for every request, for logs and background work
 *
 * Tools, resources and prompts receive this. They never take a company or
 * user ID as input, so nothing a client sends can change who they act for.
 */
export type TenantContext = {
  orgId: string;
  userId: string;
  companyName: string;
  role: Role;
  tier: Tier;
  /** Which Hyperdrive binding holds this company's data. Only the router reads it. */
  database: DatabaseBinding;
  requestId: string;
};

export function isTenantContext(value: unknown): value is TenantContext {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    isSafeId(v.orgId) &&
    isSafeId(v.userId) &&
    typeof v.companyName === "string" &&
    (ROLES as readonly unknown[]).includes(v.role) &&
    (TIERS as readonly unknown[]).includes(v.tier) &&
    (v.database === SHARED_DATABASE || isDedicatedDatabase(v.database)) &&
    typeof v.requestId === "string"
  );
}

/** One part of a key: no ":" (it separates parts), nothing empty, nothing long. */
const KEY_PART = /^[A-Za-z0-9_.-]{1,64}$/;

/**
 * A Workers KV key (or cache key, or log field) owned by one company:
 * org:<orgId>:<part>:<part>…  Every part is checked, so a value can't add its
 * own ":" and climb into another company's keys.
 */
export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  if (!isSafeId(ctx.orgId)) throw new Error("tenantKey needs a verified company ID");
  if (parts.length === 0) throw new Error("tenantKey needs at least one part after the company");
  for (const part of parts) {
    if (!KEY_PART.test(part)) throw new Error(`Invalid key part: ${JSON.stringify(part)}`);
  }
  return ["org", ctx.orgId, ...parts].join(":");
}

/**
 * The name of a Durable Object (step 11) holding one user's state in one
 * company. Always built from the verified IDs, never from tool input.
 */
export function tenantObjectName(ctx: Pick<TenantContext, "orgId" | "userId">): string {
  if (!isSafeId(ctx.orgId) || !isSafeId(ctx.userId)) throw new Error("tenantObjectName needs verified IDs");
  return `org:${ctx.orgId}:user:${ctx.userId}`;
}

/** The name of a company-wide Durable Object (shared by everyone in the company). */
export function companyObjectName(ctx: Pick<TenantContext, "orgId">): string {
  if (!isSafeId(ctx.orgId)) throw new Error("companyObjectName needs a verified company ID");
  return `org:${ctx.orgId}`;
}

/**
 * What every piece of background work carries (queue messages, Workflow
 * params, tasks, events: steps 12 to 15): who it is for, and which request
 * started it. The handler re-checks the membership before acting, because
 * the person may have been removed since.
 */
export type TenantEnvelope = { orgId: string; userId: string; requestId: string };

export function envelopeFor(ctx: TenantContext): TenantEnvelope {
  return { orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId };
}

/** For handlers: messages come back as untyped JSON, so check before trusting. */
export function isTenantEnvelope(value: unknown): value is TenantEnvelope {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return isSafeId(v.orgId) && isSafeId(v.userId) && typeof v.requestId === "string" && v.requestId !== "";
}
