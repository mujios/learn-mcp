/**
 * POST /billing/stripe/webhook (step 20): the ONLY way a company's plan
 * changes. Not the chat, not the widget, not a tool: a company has a plan
 * because Stripe says it paid.
 *
 *   1. Verify Stripe's signature on the raw body (stripe.ts). Unsigned,
 *      forged, replayed (old timestamp) or live-mode events are rejected.
 *   2. Find the company ONLY from a record this server made: the Checkout
 *      session it created for that company, or the subscription that
 *      session produced. Metadata, client_reference_id or anything else in
 *      the event that names a company is ignored.
 *   3. In one transaction, as that company (row-level security):
 *        - record the event ID; if it was already recorded, stop (twice -> once);
 *        - if this company's plan was set by a NEWER event, stop (out of order);
 *        - apply the change, with the plan from OUR checkout record or our
 *          price list, never a plan name from the event.
 *   4. Clear the cached plan, so the next tool call sees it.
 */
import { withTransaction } from "../db/postgres";
import { logLine } from "../security/redact";
import { forgetCachedPlan } from "./plans";
import { type StripeEvent, verifyWebhook } from "./stripe";
import { SHARED_DATABASE } from "../tenant/context";
import { databaseFor } from "../tenant/router";

type Outcome = { status: number; message: string };

const SUBSCRIPTION_STATUS: Record<string, "active" | "past_due" | "canceled"> = {
  active: "active",
  trialing: "active",
  past_due: "past_due",
  unpaid: "past_due",
  incomplete: "past_due",
  canceled: "canceled",
  incomplete_expired: "canceled",
  paused: "canceled",
};

const str = (value: unknown) => (typeof value === "string" ? value : null);

/** Which company the event is about, from the server's own records (no company context needed). */
async function companyFor(env: Env, event: StripeEvent): Promise<string | null> {
  const object = event.data.object;
  return withTransaction(env.APP_DATABASE_URL, async (query) => {
    if (event.type === "checkout.session.completed") {
      const [row] = await query<{ org_id: string | null }>("SELECT billing_company_for_session($1) AS org_id", [str(object.id)]);
      return row?.org_id ?? null;
    }
    if (event.type.startsWith("customer.subscription.")) {
      const [row] = await query<{ org_id: string | null }>("SELECT billing_company_for_subscription($1) AS org_id", [str(object.id)]);
      return row?.org_id ?? null;
    }
    return null;
  }, { readOnly: true });
}

/** The subscription's period end and price, from a subscription object (or its first item). */
function subscriptionDetails(object: Record<string, unknown>): { priceId: string | null; periodEnd: number | null } {
  const items = (object.items as { data?: { price?: { id?: string }; current_period_end?: number }[] } | undefined)?.data ?? [];
  const periodEnd = typeof object.current_period_end === "number" ? object.current_period_end : (items[0]?.current_period_end ?? null);
  return { priceId: items[0]?.price?.id ?? null, periodEnd };
}

async function apply(env: Env, orgId: string, event: StripeEvent): Promise<Outcome> {
  const object = event.data.object;
  const db = databaseFor(env, { orgId, database: SHARED_DATABASE });
  const outcome = await db.run(async (query): Promise<Outcome> => {
    // Twice -> once: the event ID is recorded in the same transaction as the change.
    const recorded = await query(
      "INSERT INTO stripe_events (event_id, org_id, type, created) VALUES ($1, $2, $3, $4) ON CONFLICT (event_id) DO NOTHING RETURNING event_id",
      [event.id, orgId, event.type, event.created],
    );
    if (recorded.length === 0) return { status: 200, message: "already processed" };

    const [current] = await query<{ last_event_created: string }>("SELECT last_event_created FROM company_plans WHERE org_id = $1", [orgId]);
    if (current !== undefined && Number(current.last_event_created) > event.created) {
      return { status: 200, message: "older than the plan change already applied; ignored" };
    }

    if (event.type === "checkout.session.completed") {
      // The plan comes from the session WE recorded for this company, not from the event.
      const [session] = await query<{ plan_id: string }>(
        "UPDATE checkout_sessions SET completed_at = now() WHERE org_id = $1 AND session_id = $2 RETURNING plan_id",
        [orgId, str(object.id)],
      );
      if (session === undefined) return { status: 200, message: "unknown session; ignored" };
      await query(
        `INSERT INTO company_plans (org_id, plan_id, status, stripe_customer_id, stripe_subscription_id, last_event_created)
         VALUES ($1, $2, 'active', $3, $4, $5)
         ON CONFLICT (org_id) DO UPDATE SET plan_id = $2, status = 'active', stripe_customer_id = $3,
           stripe_subscription_id = $4, last_event_created = $5, updated_at = now()`,
        [orgId, session.plan_id, str(object.customer), str(object.subscription), event.created],
      );
      return { status: 200, message: `plan set to ${session.plan_id}` };
    }

    // customer.subscription.updated / .deleted
    const { priceId, periodEnd } = subscriptionDetails(object);
    const status = event.type === "customer.subscription.deleted" ? "canceled" : (SUBSCRIPTION_STATUS[str(object.status) ?? ""] ?? "past_due");
    const [plan] = priceId ? await query<{ plan_id: string }>("SELECT plan_id FROM plans WHERE stripe_price_id = $1", [priceId]) : [];
    await query(
      `UPDATE company_plans SET status = $2, plan_id = coalesce($3, plan_id),
         current_period_end = CASE WHEN $4::bigint IS NULL THEN current_period_end ELSE to_timestamp($4::bigint) END,
         last_event_created = $5, updated_at = now()
       WHERE org_id = $1`,
      [orgId, status, plan?.plan_id ?? null, periodEnd, event.created],
    );
    return { status: 200, message: `subscription ${status}${plan ? ` on ${plan.plan_id}` : ""}` };
  }, { readOnly: false });
  await forgetCachedPlan(env, orgId);
  return outcome;
}

export async function handleStripeWebhook(request: Request, env: Env): Promise<Response> {
  const payload = await request.text();
  const verified = await verifyWebhook(payload, request.headers.get("stripe-signature"), env.STRIPE_WEBHOOK_SECRET);
  if (!verified.ok) {
    logLine("warn", "stripe webhook rejected", { reason: verified.reason });
    return new Response(`Rejected: ${verified.reason}`, { status: 400 });
  }
  const event = verified.event;
  try {
    const orgId = await companyFor(env, event);
    if (orgId === null) {
      // Not one of ours, or an event type we don't act on: acknowledge so Stripe stops retrying.
      return new Response("ignored", { status: 200 });
    }
    const outcome = await apply(env, orgId, event);
    logLine("info", "stripe webhook", { type: event.type, orgId, outcome: outcome.message });
    return new Response(outcome.message, { status: outcome.status });
  } catch (error) {
    // Stripe retries a non-2xx delivery, which is what we want if the database blinked.
    logLine("error", "stripe webhook failed", { type: event.type, error: (error as Error).message });
    return new Response("temporarily unavailable", { status: 503 });
  }
}
