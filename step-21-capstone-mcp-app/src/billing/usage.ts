/**
 * Plan limits, checked on the server (step 20; book lesson 20.15: the check
 * of who has paid goes on the server, never in the client or the model).
 *
 *   checkToolCall   at the start of EVERY tool call (the guard calls it):
 *                   spends one of the company's monthly tool calls, or
 *                   refuses with a clear, recoverable message and a way to
 *                   upgrade. get_my_plan and upgrade_plan are exempt, so a
 *                   company at its limit can still see and fix it.
 *   spendHeavyJobs  before a report or an import starts.
 *   startCheckout   a Stripe Checkout session for the company, admins only.
 *
 * Counts live in the company's CompanyUsage Durable Object (org:<orgId>),
 * named from the verified company ID: one company's usage never counts
 * against another's.
 */
import { companyObjectName, type TenantContext } from "../tenant/context";
import { toolError } from "../tools/results";
import { type CompanyPlan, type Plan, type PlanId, billingDb, currentPlan, listPlans } from "./plans";
import { createCheckoutSession } from "./stripe";
import { type Meter, type MeterCheck, monthOf } from "./usage-meter";

/** Tools that never spend usage: seeing your plan and upgrading must work at the limit. */
export const EXEMPT_TOOLS = new Set(["get_my_plan", "upgrade_plan"]);
/** An open Checkout session is reused for this long, rather than creating one per refused call. */
const REUSE_SESSION_MINUTES = 30;

export const meterFor = (env: Env, ctx: Pick<TenantContext, "orgId">) => env.COMPANY_USAGE.getByName(companyObjectName(ctx));

/** "1 Jan 2027": when this month's limits reset. */
export function resetsOn(now: Date): string {
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  return next.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}

export const pricingUrl = (env: Pick<Env, "BETTER_AUTH_URL">) => `${env.BETTER_AUTH_URL}/pricing`;

/** What the user can do about a limit: an admin gets a Checkout link, a member is told whom to ask. */
async function upgradeAdvice(env: Env, ctx: TenantContext, plan: CompanyPlan): Promise<string> {
  const plans = await listPlans(billingDb(env, ctx));
  const next = plans.find((p) => p.rank === plan.rank + 1);
  if (next === undefined) return `${ctx.companyName} is on the largest plan; the limit resets on ${resetsOn(new Date())}.`;
  if (ctx.role !== "admin") {
    return `Ask an admin of ${ctx.companyName} to upgrade to ${next.name} (they can say "upgrade to ${next.name}"). Plans: ${pricingUrl(env)}`;
  }
  // A Stripe hiccup must never hide the limit message itself: fall back to the plans page.
  const checkout = await startCheckout(env, ctx, next.plan_id).catch((error: unknown) => ({
    error: `say "upgrade to ${next.name}" to try again (${(error as Error).name})`,
  }));
  return "url" in checkout
    ? `Upgrade to ${next.name} ($${next.price_usd_cents / 100}/month) in Stripe, outside the chat: ${checkout.url} . The plan changes once Stripe confirms the payment.`
    : `Plans: ${pricingUrl(env)} (${checkout.error})`;
}

/** At the start of every tool call. Returns null to go ahead, or the result to send instead. */
export async function checkToolCall(env: Env, ctx: TenantContext, tool: string) {
  if (EXEMPT_TOOLS.has(tool)) return null;
  const plan = await currentPlan(env, ctx);
  const check = await meterFor(env, ctx).consume(monthOf(new Date()), "tool_calls", 1, plan.monthly_tool_calls);
  if (check.allowed) return null;
  return toolError(
    `Plan limit reached: ${ctx.companyName} has used all ${check.limit.toLocaleString("en")} tool calls of the ` +
      `${plan.name} plan this month, so nothing was done. The limit resets on ${resetsOn(new Date())}. ` +
      `${await upgradeAdvice(env, ctx, plan)} get_my_plan still works.`,
  );
}

export type HeavySpend = { plan: CompanyPlan; check: MeterCheck };

/** Spends `units` heavy jobs (a report year or an import each), all or nothing. */
export async function spendHeavyJobs(env: Env, ctx: TenantContext, units: number): Promise<HeavySpend> {
  const plan = await currentPlan(env, ctx);
  const check = await meterFor(env, ctx).consume(monthOf(new Date()), "heavy_jobs", units, plan.monthly_heavy_jobs);
  return { plan, check };
}

export async function refundHeavyJobs(env: Env, ctx: TenantContext, units: number): Promise<void> {
  await meterFor(env, ctx).release(monthOf(new Date()), "heavy_jobs" satisfies Meter, units);
}

export function heavyLimitReached(ctx: TenantContext, spend: HeavySpend, units: number, advice: string) {
  return toolError(
    `Plan limit reached: this needs ${units} heavy job(s), and ${ctx.companyName} has ` +
      `${Math.max(0, spend.check.limit - spend.check.used)} of the ${spend.plan.name} plan's ${spend.check.limit} left this month ` +
      `(resets on ${resetsOn(new Date())}). Nothing was started. ${advice}`,
  );
}

export async function heavyAdvice(env: Env, ctx: TenantContext, plan: CompanyPlan): Promise<string> {
  return upgradeAdvice(env, ctx, plan);
}

export type CheckoutStart = { url: string; sessionId: string; plan: Plan; reused: boolean } | { error: string };

/**
 * A Checkout session for the company to move to `target`. Admins only, only
 * to a bigger plan, and recorded against THIS company, so the webhook can
 * find it later without trusting anything Stripe sends back.
 */
export async function startCheckout(env: Env, ctx: TenantContext, target: PlanId): Promise<CheckoutStart> {
  if (ctx.role !== "admin") return { error: `Only an admin of ${ctx.companyName} can change its plan.` };
  const db = billingDb(env, ctx);
  const [plans, current] = await Promise.all([listPlans(db), currentPlan(env, ctx)]);
  const plan = plans.find((p) => p.plan_id === target);
  if (plan === undefined) return { error: `There is no ${target} plan.` };
  if (plan.rank <= current.rank) return { error: `${ctx.companyName} is already on ${current.name}; ${plan.name} isn't an upgrade.` };
  if (plan.stripe_price_id === null) return { error: "Billing isn't set up on this server yet (no Stripe price for that plan)." };

  const [open] = await db.run((query) =>
    query<{ session_id: string; url: string }>(
      `SELECT session_id, url FROM checkout_sessions
       WHERE org_id = $1 AND plan_id = $2 AND completed_at IS NULL AND expires_at > now() + interval '10 minutes'
         AND created_at > now() - make_interval(mins => $3)
       ORDER BY created_at DESC LIMIT 1`,
      [ctx.orgId, plan.plan_id, REUSE_SESSION_MINUTES],
    ),
  );
  if (open !== undefined) return { url: open.url, sessionId: open.session_id, plan, reused: true };

  const session = await createCheckoutSession(env, {
    priceId: plan.stripe_price_id,
    customerEmail: null,
    successUrl: `${env.BETTER_AUTH_URL}/billing/success`,
    cancelUrl: `${env.BETTER_AUTH_URL}/billing/cancelled`,
    // For reading Stripe's dashboard only; the webhook never trusts it.
    reference: ctx.orgId,
  });
  await db.run(
    (query) =>
      query(
        `INSERT INTO checkout_sessions (org_id, session_id, plan_id, created_by, url, expires_at)
         VALUES ($1, $2, $3, $4, $5, to_timestamp($6))`,
        [ctx.orgId, session.id, plan.plan_id, ctx.userId, session.url, session.expires_at || Math.floor(Date.now() / 1000) + 86_400],
      ),
    { readOnly: false },
  );
  return { url: session.url, sessionId: session.id, plan, reused: false };
}
