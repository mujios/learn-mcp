/**
 * The two events this server offers, and the company event log behind them
 * (Neon `events`, RLS). Every function runs inside the company's transaction
 * and also filters by org_id itself.
 *
 *   order.created            a new order was placed (create_order, submit_draft,
 *                            the order form). Payload: the order's reference,
 *                            total, customer name and date. Never emails or lines:
 *                            fetch the full order with get_order if needed.
 *   sales.threshold_reached  this month's sales crossed the company's sales
 *                            threshold (update_company_settings). Payload: the
 *                            month, its total so far and the threshold. Sent once
 *                            per month and threshold.
 *
 * Payloads are minimal on purpose (spec: Payload minimality): enough to
 * decide what to do, nothing a log or a queue shouldn't hold.
 */
import type { Query } from "../db/postgres";

export const EVENT_NAMES = ["order.created", "sales.threshold_reached"] as const;
export type EventName = (typeof EVENT_NAMES)[number];

export type OrderCreated = { order_ref: string; total: number; currency: string; customer: string; order_date: string };
export type ThresholdReached = { month: string; total: number; threshold: number; currency: string };
export type EventData = OrderCreated | ThresholdReached;

/** What events/list returns for each event type. */
export const EVENT_DESCRIPTORS = [
  {
    name: "order.created",
    description:
      "Fires when a new order is placed in the company (by a tool, a draft or the order form). " +
      "To see the full order, call get_order with its order_ref; to show recent orders, list_orders " +
      "(it shows a table).",
    delivery: ["poll", "webhook"],
    inputSchema: {
      type: "object",
      properties: {
        min_total: { type: "number", minimum: 0, description: "Only orders worth at least this much." },
      },
      additionalProperties: false,
    },
    payloadSchema: {
      type: "object",
      properties: {
        order_ref: { type: "string" },
        total: { type: "number" },
        currency: { type: "string" },
        customer: { type: "string" },
        order_date: { type: "string", format: "date" },
      },
      required: ["order_ref", "total", "currency", "customer", "order_date"],
    },
  },
  {
    name: "sales.threshold_reached",
    description:
      "Fires once per month when the month's sales cross the company's sales threshold (set with " +
      "update_company_settings). A good moment to show get_sales_summary by month (a chart) or to " +
      "start generate_sales_report for the year.",
    delivery: ["poll", "webhook"],
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    payloadSchema: {
      type: "object",
      properties: {
        month: { type: "string", description: "YYYY-MM" },
        total: { type: "number" },
        threshold: { type: "number" },
        currency: { type: "string" },
      },
      required: ["month", "total", "threshold", "currency"],
    },
  },
] as const;

export function isEventName(value: unknown): value is EventName {
  return (EVENT_NAMES as readonly unknown[]).includes(value);
}

/**
 * Cursors are opaque to clients. Inside they are "e1." + the company's own
 * event sequence number, which restarts at 1 for every company: nothing in
 * a cursor says anything about other companies.
 */
export const cursorFor = (seq: number) => `e1.${seq}`;
export function seqOf(cursor: string): number | null {
  const match = /^e1\.(\d{1,15})$/.exec(cursor);
  return match ? Number(match[1]) : null;
}

export type StoredEvent = { seq: number; event_id: string; name: EventName; data: EventData; occurred_at: string };

const SELECT_EVENT = `seq::int AS seq, event_id, name, data,
  to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS occurred_at`;

/**
 * Appends an event, numbered within the company. A transaction-scoped
 * advisory lock per company serialises appends, so two never take the same
 * number. Returns the stored event, or null if this event_id was already
 * recorded (a duplicate delivery: nothing changes).
 */
export async function appendEvent(
  query: Query,
  orgId: string,
  eventId: string,
  name: EventName,
  data: EventData,
): Promise<StoredEvent | null> {
  await query("SELECT pg_advisory_xact_lock(hashtextextended($1, 15))", [orgId]);
  const [row] = await query<StoredEvent>(
    `INSERT INTO events (org_id, seq, event_id, name, data)
     SELECT $1, coalesce(max(seq), 0) + 1, $2, $3, $4::jsonb FROM events WHERE org_id = $1
     ON CONFLICT (org_id, event_id) DO NOTHING
     RETURNING ${SELECT_EVENT}`,
    [orgId, eventId, name, JSON.stringify(data)],
  );
  return row ?? null;
}

/** The company's latest event number (0 when it has none): "now", as a position. */
export async function headSeq(query: Query, orgId: string): Promise<number> {
  const [row] = await query<{ head: number }>("SELECT coalesce(max(seq), 0)::int AS head FROM events WHERE org_id = $1", [orgId]);
  return row?.head ?? 0;
}

/** Events of one type after a position, oldest first, with the optional order.created filter. */
export async function eventsAfter(
  query: Query,
  args: { orgId: string; name: EventName; afterSeq: number; minTotal: number | null; notBefore: string | null; limit: number },
): Promise<StoredEvent[]> {
  return query<StoredEvent>(
    `SELECT ${SELECT_EVENT} FROM events
     WHERE org_id = $1 AND name = $2 AND seq > $3
       AND ($4::numeric IS NULL OR (data->>'total')::numeric >= $4)
       AND ($5::timestamptz IS NULL OR occurred_at >= $5)
     ORDER BY seq LIMIT $6`,
    [args.orgId, args.name, args.afterSeq, args.minTotal, args.notBefore, args.limit],
  );
}

/** The company's most recent events, newest first (for list_recent_events). */
export function recentEvents(query: Query, orgId: string, name: EventName | null, limit: number): Promise<StoredEvent[]> {
  return query<StoredEvent>(
    `SELECT ${SELECT_EVENT} FROM events WHERE org_id = $1 AND ($2::text IS NULL OR name = $2)
     ORDER BY seq DESC LIMIT $3`,
    [orgId, name, limit],
  );
}

/** An event as the spec's EventOccurrence. */
export function occurrence(event: StoredEvent, withCursor: boolean) {
  return {
    eventId: event.event_id,
    name: event.name,
    timestamp: event.occurred_at,
    data: event.data,
    ...(withCursor && { cursor: cursorFor(event.seq) }),
  };
}
