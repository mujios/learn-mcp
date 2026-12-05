/**
 * The company's event log (MCP Events, step 15), for the property product:
 *
 *   rent.overdue    an invoice passed its due date plus the grace days with a
 *                   balance left (the rent reminder Workflow notices). Payload:
 *                   the invoice, tenant, unit, balance and days overdue.
 *   ticket.opened   a maintenance ticket was opened (open_ticket or the form).
 *                   Payload: the ticket, unit, title and priority.
 *
 * Each company has its own numbered log; payloads are minimal on purpose.
 */
import type { Query } from "../db/postgres";

export const EVENT_NAMES = ["rent.overdue", "ticket.opened"] as const;
export type EventName = (typeof EVENT_NAMES)[number];

export type RentOverdue = { invoice_id: number; tenant: string; unit: string; period: string; balance: number; days_overdue: number; currency: string };
export type TicketOpened = { ticket_id: number; unit: string; title: string; priority: string };
export type EventData = RentOverdue | TicketOpened;

/** What events/list returns for each event type. */
export const EVENT_DESCRIPTORS = [
  {
    name: "rent.overdue",
    description:
      "Fires when an invoice is past its due date plus the company's grace days and still has a balance. " +
      "To show who owes what, call rent_roll (it shows a table); for one tenant, get_lease (a lease card).",
    delivery: ["poll", "webhook"],
    inputSchema: {
      type: "object",
      properties: { min_balance: { type: "number", minimum: 0, description: "Only balances of at least this much." } },
      additionalProperties: false,
    },
    payloadSchema: {
      type: "object",
      properties: {
        invoice_id: { type: "number" },
        tenant: { type: "string" },
        unit: { type: "string" },
        period: { type: "string", description: "YYYY-MM" },
        balance: { type: "number" },
        days_overdue: { type: "number" },
        currency: { type: "string" },
      },
      required: ["invoice_id", "tenant", "unit", "period", "balance", "days_overdue", "currency"],
    },
  },
  {
    name: "ticket.opened",
    description:
      "Fires when a maintenance ticket is opened. To show open work, call list_tickets; for one, get_ticket.",
    delivery: ["poll", "webhook"],
    inputSchema: {
      type: "object",
      properties: { urgent_only: { type: "boolean", description: "Only urgent tickets." } },
      additionalProperties: false,
    },
    payloadSchema: {
      type: "object",
      properties: { ticket_id: { type: "number" }, unit: { type: "string" }, title: { type: "string" }, priority: { type: "string" } },
      required: ["ticket_id", "unit", "title", "priority"],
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

/** A subscription's filter: min_balance (rent.overdue) or urgent_only (ticket.opened). */
export type EventFilter = { minBalance: number | null; urgentOnly: boolean };
export function filterOf(args: Readonly<Record<string, unknown>>): EventFilter {
  return { minBalance: typeof args.min_balance === "number" ? args.min_balance : null, urgentOnly: args.urgent_only === true };
}
/** The same filter, for one event (webhook fan-out). */
export function passes(event: { data: unknown }, filter: EventFilter): boolean {
  const data = event.data as { balance?: number; priority?: string };
  if (filter.minBalance !== null && (data.balance ?? 0) < filter.minBalance) return false;
  if (filter.urgentOnly && data.priority !== "urgent") return false;
  return true;
}

/** Events of one type after a position, oldest first, with the subscription's filter. */
export async function eventsAfter(
  query: Query,
  args: { orgId: string; name: EventName; afterSeq: number; filter: EventFilter; notBefore: string | null; limit: number },
): Promise<StoredEvent[]> {
  return query<StoredEvent>(
    `SELECT ${SELECT_EVENT} FROM events
     WHERE org_id = $1 AND name = $2 AND seq > $3
       AND ($4::numeric IS NULL OR (data->>'balance')::numeric >= $4)
       AND (NOT $5 OR data->>'priority' = 'urgent')
       AND ($6::timestamptz IS NULL OR occurred_at >= $6)
     ORDER BY seq LIMIT $7`,
    [args.orgId, args.name, args.afterSeq, args.filter.minBalance, args.filter.urgentOnly, args.notBefore, args.limit],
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
