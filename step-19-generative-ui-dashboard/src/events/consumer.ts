/**
 * The events queue consumer (same Worker as /mcp):
 *
 *   record   an order was saved: append order.created to the company's log;
 *            if the month's sales have now crossed the company's threshold,
 *            append sales.threshold_reached (once per month and threshold);
 *            then fan out to the company's webhook subscribers.
 *   deliver  POST one event to one subscription, signed, after re-checking
 *            that the subscriber is still a member of the company.
 *
 * Tenant rules: every message carries the tenant envelope; the log is
 * written through the tenant router (RLS); fan-out only ever reads the
 * subscribers OF THAT COMPANY and their own UserState objects. A duplicate
 * "record" message finds its event_id already stored and sends nothing.
 */
import { z } from "zod";
import { findMembership } from "../auth/membership";
import { getOrder } from "../sales/orders";
import { userStateFor } from "../state/access";
import { isTenantEnvelope, type TenantEnvelope } from "../tenant/context";
import { databaseFor, findPlacement } from "../tenant/router";
import type { EventsMessage } from "./emit";
import { type StoredEvent, appendEvent, occurrence } from "./log";
import { postSigned } from "./webhook";
import { logLine } from "../security/redact";
import { inSpan } from "../observability/trace";

const CURRENCY = "PKR";
const DEFAULT_THRESHOLD = 100_000;
/** Delivery attempts per event and subscription before it is abandoned (spec: bounded retries). */
export const MAX_ATTEMPTS = 3;
const RETRY_DELAY_SECONDS = 30;

const envelopeSchema = z.custom<TenantEnvelope>(isTenantEnvelope);
const messageSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("record"), envelope: envelopeSchema, orderRef: z.string().max(60) }),
  z.object({
    kind: z.literal("deliver"),
    envelope: envelopeSchema,
    subscriptionId: z.string().regex(/^sub_[a-f0-9]{16}$/),
    webhookId: z.string().regex(/^msg_[A-Za-z0-9_-]{8,80}$/),
    occurrence: z.object({ eventId: z.string(), name: z.string(), timestamp: z.string(), data: z.unknown(), cursor: z.null() }),
  }),
]);

/** Structured logs, with secrets removed (src/security/redact.ts). */
const log = logLine;

/** Records the order's events; returns the ones that are new (a duplicate message returns none). */
async function record(env: Env, envelope: TenantEnvelope, orderRef: string): Promise<{ events: StoredEvent[]; subscribers: string[] }> {
  const placement = await findPlacement(env, envelope.orgId);
  return databaseFor(env, { orgId: envelope.orgId, database: placement.database }).run(
    async (query) => {
      const order = await getOrder(query, envelope.orgId, orderRef);
      if (order === null) return { events: [], subscribers: [] };
      const fresh: StoredEvent[] = [];
      const created = await appendEvent(query, envelope.orgId, `order.created:${order.order_ref}`, "order.created", {
        order_ref: order.order_ref,
        total: order.total,
        currency: CURRENCY,
        customer: order.customer,
        order_date: order.order_date,
      });
      if (created) fresh.push(created);

      // The month's sales so far, against the company's threshold.
      const month = order.order_date.slice(0, 7);
      const [sums] = await query<{ total: number; threshold: number | null }>(
        `SELECT coalesce(sum(i.quantity * i.unit_price), 0)::float8 AS total,
                (SELECT sales_threshold::float8 FROM company_settings WHERE org_id = $1) AS threshold
         FROM orders AS o JOIN order_items AS i ON i.org_id = o.org_id AND i.order_id = o.order_id
         WHERE o.org_id = $1 AND o.order_date >= ($2 || '-01')::date AND o.order_date < (($2 || '-01')::date + interval '1 month')`,
        [envelope.orgId, month],
      );
      const threshold = sums?.threshold ?? DEFAULT_THRESHOLD;
      const total = Math.round((sums?.total ?? 0) * 100) / 100;
      if (total >= threshold) {
        // Once per month and threshold: the event_id makes a second crossing a no-op.
        const crossed = await appendEvent(query, envelope.orgId, `sales.threshold_reached:${month}:${threshold}`, "sales.threshold_reached", {
          month, total, threshold, currency: CURRENCY,
        });
        if (crossed) fresh.push(crossed);
      }
      const subscribers = fresh.length === 0 ? [] : (
        await query<{ user_id: string }>("SELECT user_id FROM event_subscribers WHERE org_id = $1", [envelope.orgId])
      ).map((r) => r.user_id);
      return { events: fresh, subscribers };
    },
    { readOnly: false },
  );
}

/** Queues one delivery per (new event, matching subscription) in the company. */
async function fanOut(env: Env, envelope: TenantEnvelope, events: StoredEvent[], subscribers: string[]): Promise<number> {
  const deliveries: MessageSendRequest<EventsMessage>[] = [];
  for (const userId of subscribers) {
    const stub = userStateFor(env, { orgId: envelope.orgId, userId });
    for (const event of events) {
      for (const sub of await stub.webhooks(event.name)) {
        const minTotal = typeof sub.arguments.min_total === "number" ? sub.arguments.min_total : null;
        if (event.name === "order.created" && minTotal !== null && (event.data as { total: number }).total < minTotal) continue;
        deliveries.push({
          body: {
            kind: "deliver",
            envelope: { orgId: envelope.orgId, userId, requestId: envelope.requestId },
            subscriptionId: sub.id,
            webhookId: `msg_${crypto.randomUUID().replaceAll("-", "")}`,
            occurrence: { ...occurrence(event, false), cursor: null },
          },
        });
      }
    }
  }
  for (let i = 0; i < deliveries.length; i += 50) {
    const batch = deliveries.slice(i, i + 50);
    await inSpan("queue send", { "messaging.destination": "events", "messaging.batch.size": batch.length }, () => env.EVENTS.sendBatch(batch));
  }
  return deliveries.length;
}

/** Delivers one event to one subscription. Returns "retry" when it should be tried again later. */
async function deliver(env: Env, message: Extract<EventsMessage, { kind: "deliver" }>, attempts: number): Promise<"done" | "retry"> {
  const { envelope } = message;
  const stub = userStateFor(env, envelope);
  const subscription = (await stub.webhooks()).find((w) => w.id === message.subscriptionId);
  if (subscription === undefined) return "done"; // unsubscribed or expired meanwhile

  // Delivery-time authorization: a removed member's subscriptions end now.
  if ((await findMembership(env.AUTH_DB, envelope.userId, envelope.orgId)) === null) {
    await postSigned({
      url: subscription.url,
      secret: subscription.secret,
      subscriptionId: subscription.id,
      webhookId: `msg_terminated_${crypto.randomUUID().replaceAll("-", "")}`,
      body: { type: "terminated", error: { code: -32024, message: "Forbidden", data: { reason: "Access revoked" } } },
    });
    await stub.removeWebhook(subscription.id);
    log("warn", "webhook subscription terminated: subscriber left the company", { requestId: envelope.requestId });
    return "done";
  }

  const outcome = await postSigned({
    url: subscription.url,
    secret: subscription.secret,
    subscriptionId: subscription.id,
    webhookId: message.webhookId,
    body: message.occurrence,
  });
  if (outcome.ok) {
    await stub.recordDelivery(subscription.id, null);
    return "done";
  }
  if (outcome.retry && attempts < MAX_ATTEMPTS) return "retry";
  await stub.recordDelivery(subscription.id, outcome.error);
  return "done";
}

export async function consumeEvents(batch: MessageBatch<unknown>, env: Env): Promise<void> {
  for (const message of batch.messages) {
    const parsed = messageSchema.safeParse(message.body);
    if (!parsed.success) {
      log("error", "malformed events message dropped", { id: message.id });
      message.ack();
      continue;
    }
    const body = parsed.data;
    try {
      if (body.kind === "record") {
        const { events, subscribers } = await record(env, body.envelope, body.orderRef);
        const queued = await fanOut(env, body.envelope, events, subscribers);
        log("info", "events recorded", { requestId: body.envelope.requestId, events: events.map((e) => e.name), deliveries: queued });
        message.ack();
      } else if ((await deliver(env, body, message.attempts)) === "retry") {
        message.retry({ delaySeconds: RETRY_DELAY_SECONDS * message.attempts });
      } else {
        message.ack();
      }
    } catch (error) {
      log("error", "events message failed, will retry", { requestId: body.envelope.requestId, error: (error as Error).message });
      message.retry({ delaySeconds: RETRY_DELAY_SECONDS * message.attempts });
    }
  }
}
