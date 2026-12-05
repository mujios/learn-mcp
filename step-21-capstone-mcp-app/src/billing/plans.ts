/**
 * Plans and each company's plan (step 20). Billing rows live in the SHARED
 * database for every company (enterprise ones too), read through the tenant
 * router so row-level security applies: a company only ever sees its own.
 *
 * The plan is read on every tool call, so it is cached in KV for at most a
 * minute (org:<orgId>:plan). The webhook deletes that key when the plan
 * changes, so an upgrade shows at once. Background work re-reads Neon
 * directly (freshPlan) at its run-time check, never the cache.
 */
import { SHARED_DATABASE, type TenantContext, tenantKey } from "../tenant/context";
import { type TenantDatabase, databaseFor } from "../tenant/router";

export const PLAN_IDS = ["free", "pro", "business"] as const;
export type PlanId = (typeof PLAN_IDS)[number];

export type Plan = {
  plan_id: PlanId;
  name: string;
  rank: number;
  price_usd_cents: number;
  monthly_tool_calls: number;
  monthly_heavy_jobs: number;
  max_members: number;
  /** Units under management: the property product's main limit. */
  max_units: number;
  stripe_price_id: string | null;
};

export type CompanyPlan = Plan & {
  status: "active" | "past_due" | "canceled";
  current_period_end: string | null;
  /** True when the company has never bought a plan (no billing row). */
  is_default: boolean;
};

const PLAN_CACHE_SECONDS = 60;

/** The shared database, as this company (billing always lives there). */
export function billingDb(env: Env, ctx: Pick<TenantContext, "orgId">): TenantDatabase {
  return databaseFor(env, { orgId: ctx.orgId, database: SHARED_DATABASE });
}

export async function listPlans(db: TenantDatabase): Promise<Plan[]> {
  return db.run((query) =>
    query<Plan>(
      `SELECT plan_id, name, rank, price_usd_cents, monthly_tool_calls, monthly_heavy_jobs, max_members, max_units, stripe_price_id
       FROM plans ORDER BY rank`,
    ),
  );
}

/** The company's plan from Neon (no cache). No billing row, or a canceled one: Free. */
export async function freshPlan(db: TenantDatabase, orgId: string): Promise<CompanyPlan> {
  return db.run(async (query) => {
    const [row] = await query<Plan & { status: CompanyPlan["status"]; current_period_end: string | null }>(
      `SELECT p.plan_id, p.name, p.rank, p.price_usd_cents, p.monthly_tool_calls, p.monthly_heavy_jobs, p.max_members, p.max_units,
              p.stripe_price_id, c.status,
              to_char(c.current_period_end AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS current_period_end
       FROM company_plans AS c JOIN plans AS p ON p.plan_id = c.plan_id
       WHERE c.org_id = $1`,
      [orgId],
    );
    if (row !== undefined && row.status !== "canceled") return { ...row, is_default: false };
    const [free] = await query<Plan>(
      `SELECT plan_id, name, rank, price_usd_cents, monthly_tool_calls, monthly_heavy_jobs, max_members, max_units, stripe_price_id
       FROM plans WHERE plan_id = 'free'`,
    );
    if (free === undefined) throw new Error("The plans table has no Free plan (migration 016)");
    return { ...free, status: row?.status ?? "active", current_period_end: row?.current_period_end ?? null, is_default: row === undefined };
  });
}

/** The company's plan for a tool call: KV first (up to a minute old), else Neon. */
export async function currentPlan(env: Env, ctx: Pick<TenantContext, "orgId">): Promise<CompanyPlan> {
  const key = tenantKey(ctx, "plan");
  const cached = await env.CACHE.get<CompanyPlan>(key, "json");
  if (cached !== null && PLAN_IDS.includes(cached.plan_id)) return cached;
  const plan = await freshPlan(billingDb(env, ctx), ctx.orgId);
  await env.CACHE.put(key, JSON.stringify(plan), { expirationTtl: PLAN_CACHE_SECONDS });
  return plan;
}

export async function forgetCachedPlan(env: Env, orgId: string): Promise<void> {
  await env.CACHE.delete(tenantKey({ orgId }, "plan"));
}

/** Can work started on `started` continue on `now`? Only if the plan didn't go down. */
export function planStillCovers(started: PlanId, now: CompanyPlan): boolean {
  return PLAN_IDS.indexOf(now.plan_id) >= PLAN_IDS.indexOf(started);
}
