/**
 * Producing events (step 15): a tool or a Workflow hands the finished event
 * to the events queue and returns. Recording it in the company's log and
 * delivering webhooks happen in the background (src/events/consumer.ts).
 * The event ID makes a second recording of the same event a no-op.
 */
import { env } from "cloudflare:workers";
import type { TenantEnvelope } from "../tenant/context";
import type { EventData, EventName } from "./log";
import { logLine } from "../security/redact";
import { inSpan } from "../observability/trace";

export type EventsMessage =
  | { kind: "record"; envelope: TenantEnvelope; eventId: string; name: EventName; data: EventData }
  | {
      kind: "deliver";
      envelope: TenantEnvelope;
      subscriptionId: string;
      webhookId: string;
      occurrence: { eventId: string; name: string; timestamp: string; data: unknown; cursor: null };
    };

/** Queues one event for the company in the envelope. A failure is logged, never thrown: the work it reports is done. */
export async function emitEvent(envelope: TenantEnvelope, eventId: string, name: EventName, data: EventData, queue: Queue = env.EVENTS): Promise<void> {
  try {
    const message: EventsMessage = { kind: "record", envelope, eventId, name, data };
    await inSpan("queue send", { "messaging.destination": "events", "messaging.batch.size": 1, "org.id": envelope.orgId }, () => queue.send(message));
  } catch (error) {
    logLine("error", "event not queued", { requestId: envelope.requestId, name, error: (error as Error).message });
  }
}
