/**
 * Maintenance tickets. A ticket's description is typed by a person (often
 * relaying a tenant's message): it is DATA, shown quoted as untrusted, and
 * never followed as an instruction (step 16).
 */
import type { Query } from "../db/postgres";

export const TICKET_STATUSES = ["open", "in_progress", "resolved", "closed"] as const;
export const TICKET_PRIORITIES = ["low", "normal", "urgent"] as const;

export type TicketRow = {
  ticket_id: number;
  property: string;
  unit: string;
  title: string;
  description: string;
  priority: (typeof TICKET_PRIORITIES)[number];
  status: (typeof TICKET_STATUSES)[number];
  opened_at: string;
  age_days: number;
  resolved_at: string | null;
  resolution_note: string | null;
};

const SELECT_TICKETS = `
  SELECT t.ticket_id::int, p.name AS property, u.label AS unit, t.title, t.description, t.priority, t.status,
         to_char(t.opened_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS opened_at,
         (current_date - t.opened_at::date)::int AS age_days,
         to_char(t.resolved_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS resolved_at, t.resolution_note
  FROM maintenance_tickets t
  JOIN units u ON u.org_id = t.org_id AND u.unit_id = t.unit_id
  JOIN properties p ON p.org_id = u.org_id AND p.property_id = u.property_id
  WHERE t.org_id = $1`;

/** Open work first: urgent, then oldest. `status` null means everything not closed. */
export async function listTickets(q: Query, orgId: string, status: TicketRow["status"] | null, limit: number): Promise<TicketRow[]> {
  return q<TicketRow>(
    `${SELECT_TICKETS} AND (($2::text IS NULL AND t.status <> 'closed') OR t.status = $2)
     ORDER BY (t.status IN ('resolved', 'closed')), (t.priority = 'urgent') DESC, t.opened_at LIMIT $3`,
    [orgId, status, limit],
  );
}

export async function getTicket(q: Query, orgId: string, ticketId: number): Promise<TicketRow | null> {
  const [row] = await q<TicketRow>(`${SELECT_TICKETS} AND t.ticket_id = $2`, [orgId, ticketId]);
  return row ?? null;
}

export async function openTicket(
  q: Query,
  t: { orgId: string; unitId: number; title: string; description: string; priority: TicketRow["priority"]; by: string },
): Promise<number> {
  const [row] = await q<{ ticket_id: number }>(
    `INSERT INTO maintenance_tickets (org_id, unit_id, title, description, priority, opened_by)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING ticket_id::int`,
    [t.orgId, t.unitId, t.title, t.description, t.priority, t.by],
  );
  return row!.ticket_id;
}

/** Moves a ticket on. A resolution note is required to resolve; resolving stamps the time. */
export async function updateTicket(
  q: Query,
  u: { orgId: string; ticketId: number; status: TicketRow["status"] | null; priority: TicketRow["priority"] | null; note: string | null },
): Promise<boolean> {
  const rows = await q(
    `UPDATE maintenance_tickets SET
       status = coalesce($3, status),
       priority = coalesce($4, priority),
       resolution_note = coalesce($5, resolution_note),
       resolved_at = CASE WHEN $3 = 'resolved' AND resolved_at IS NULL THEN now()
                          WHEN $3 IN ('open', 'in_progress') THEN NULL ELSE resolved_at END
     WHERE org_id = $1 AND ticket_id = $2 RETURNING ticket_id`,
    [u.orgId, u.ticketId, u.status, u.priority, u.note],
  );
  return rows.length === 1;
}
