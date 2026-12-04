/**
 * Emitting events from tool calls: put a small message on the events queue
 * and return. Recording the event, checking the monthly threshold and
 * delivering webhooks all happen in the queue consumer, so a slow or broken
 * webhook endpoint can never slow down or break create_order.
 */
import { env } from "cloudflare:workers";
import { type TenantContext, type TenantEnvelope, envelopeFor } from "../tenant/context";
import { logLine } from "../security/redact";
import { inSpan } from "../observability/trace";

/** Messages on the events queue. Both carry the tenant envelope. */
export type EventsMessage =
  | { kind: "record"; envelope: TenantEnvelope; orderRef: string }
  | {
      kind: "deliver";
      envelope: TenantEnvelope;
      subscriptionId: string;
      /** Unique per (event, subscription), the same on every retry (Standard Webhooks). */
      webhookId: string;
      occurrence: { eventId: string; name: string; timestamp: string; data: unknown; cursor: null };
    };

/** After an order is saved: record order.created (and maybe sales.threshold_reached) in the background. */
export async function emitOrderCreated(ctx: TenantContext, orderRef: string): Promise<void> {
  try {
    const message: EventsMessage = { kind: "record", envelope: envelopeFor(ctx), orderRef };
    await inSpan("queue send", { "messaging.destination": "events", "messaging.batch.size": 1, "org.id": ctx.orgId }, () => env.EVENTS.send(message));
  } catch (error) {
    // The order is saved; a lost event must not turn that into an error for the user.
    logLine("error", "event not queued", { requestId: ctx.requestId, error: (error as Error).message });
  }
}
