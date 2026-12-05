/**
 * Leases, rent invoices and payments. Nothing derived is stored: an
 * invoice's paid amount and balance come from its payments, and "overdue"
 * means an issued invoice with a balance, past its due date plus the
 * company's grace days. Every statement filters on the company ($1) and runs
 * under row-level security.
 */
import type { Query } from "../db/postgres";

export type LeaseCard = {
  lease_id: number;
  status: string;
  property: string;
  unit: string;
  tenant: string;
  tenant_email: string | null;
  tenant_phone: string | null;
  start_date: string;
  end_date: string | null;
  ended_on: string | null;
  monthly_rent: number;
  deposit: number;
  due_day: number;
  notes: string | null;
  balance: number;
  open_invoices: { invoice_id: number; period: string; due_date: string; amount: number; paid: number; balance: number }[];
  recent_payments: { paid_on: string; amount: number; method: string; reference: string | null }[];
};

export type RentRollRow = {
  lease_id: number;
  invoice_id: number | null;
  property: string;
  unit: string;
  tenant: string;
  rent: number;
  due_date: string | null;
  paid: number;
  balance: number;
  days_overdue: number;
  status: "paid" | "part paid" | "due" | "overdue" | "not invoiced";
};

/** "2026-12" or "2026-12-01" -> the 1st of that month, as YYYY-MM-DD. */
export function periodStart(period: string): string {
  return `${period.slice(0, 7)}-01`;
}

export type NewLease = {
  orgId: string;
  unitId: number;
  renterId: number;
  startDate: string;
  endDate: string | null;
  monthlyRent: number;
  deposit: number;
  dueDay: number;
  notes: string | null;
  createdBy: string;
};

/** Throws a unique violation (23505) if the unit already has an active lease: the database's rule. */
export async function createLease(q: Query, l: NewLease): Promise<number> {
  const [row] = await q<{ lease_id: number }>(
    `INSERT INTO leases (org_id, unit_id, renter_id, start_date, end_date, monthly_rent, deposit, due_day, notes, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING lease_id::int`,
    [l.orgId, l.unitId, l.renterId, l.startDate, l.endDate, l.monthlyRent, l.deposit, l.dueDay, l.notes, l.createdBy],
  );
  return row!.lease_id;
}

export async function endLease(q: Query, orgId: string, leaseId: number, endedOn: string, reason: string): Promise<boolean> {
  const rows = await q(
    `UPDATE leases SET status = 'ended', ended_on = $3, ended_reason = $4, end_date = coalesce(end_date, $3)
     WHERE org_id = $1 AND lease_id = $2 AND status = 'active' RETURNING lease_id`,
    [orgId, leaseId, endedOn, reason],
  );
  return rows.length === 1;
}

const INVOICE_BALANCES = `
  SELECT i.org_id, i.invoice_id, i.lease_id, i.period, i.amount, i.due_date, i.status,
         coalesce((SELECT sum(p.amount) FROM payments p WHERE p.org_id = i.org_id AND p.invoice_id = i.invoice_id), 0) AS paid
  FROM rent_invoices i WHERE i.org_id = $1`;

export async function getLease(q: Query, orgId: string, leaseId: number): Promise<LeaseCard | null> {
  const [lease] = await q<Omit<LeaseCard, "balance" | "open_invoices" | "recent_payments">>(
    `SELECT l.lease_id::int, l.status, p.name AS property, u.label AS unit, r.full_name AS tenant,
            r.email AS tenant_email, r.phone AS tenant_phone, l.start_date::text, l.end_date::text, l.ended_on::text,
            l.monthly_rent::float8, l.deposit::float8, l.due_day::int, l.notes
     FROM leases l
     JOIN units u ON u.org_id = l.org_id AND u.unit_id = l.unit_id
     JOIN properties p ON p.org_id = u.org_id AND p.property_id = u.property_id
     JOIN renters r ON r.org_id = l.org_id AND r.renter_id = l.renter_id
     WHERE l.org_id = $1 AND l.lease_id = $2`,
    [orgId, leaseId],
  );
  if (lease === undefined) return null;
  const open = await q<LeaseCard["open_invoices"][number]>(
    `SELECT b.invoice_id::int, to_char(b.period, 'YYYY-MM') AS period, b.due_date::text, b.amount::float8,
            b.paid::float8, (b.amount - b.paid)::float8 AS balance
     FROM (${INVOICE_BALANCES}) b WHERE b.lease_id = $2 AND b.status = 'issued' AND b.amount > b.paid ORDER BY b.period`,
    [orgId, leaseId],
  );
  const recent = await q<LeaseCard["recent_payments"][number]>(
    `SELECT p.paid_on::text, p.amount::float8, p.method, p.reference
     FROM payments p JOIN rent_invoices i ON i.org_id = p.org_id AND i.invoice_id = p.invoice_id
     WHERE p.org_id = $1 AND i.lease_id = $2 ORDER BY p.paid_on DESC, p.payment_id DESC LIMIT 5`,
    [orgId, leaseId],
  );
  return { ...lease, balance: open.reduce((s, i) => s + i.balance, 0), open_invoices: open, recent_payments: recent };
}

/** The leases a unit label points at (active first): to find a lease from what a person says. */
export async function findLeases(q: Query, orgId: string, by: { unit?: string | null; tenant?: string | null }): Promise<{ lease_id: number; label: string }[]> {
  return q<{ lease_id: number; label: string }>(
    `SELECT l.lease_id::int, p.name || ' ' || u.label || ', ' || r.full_name || ' (' || l.status || ')' AS label
     FROM leases l
     JOIN units u ON u.org_id = l.org_id AND u.unit_id = l.unit_id
     JOIN properties p ON p.org_id = u.org_id AND p.property_id = u.property_id
     JOIN renters r ON r.org_id = l.org_id AND r.renter_id = l.renter_id
     WHERE l.org_id = $1
       AND ($2::text IS NULL OR lower(u.label) = lower($2))
       AND ($3::text IS NULL OR lower(r.full_name) = lower($3) OR r.email = lower($3))
     ORDER BY (l.status = 'active') DESC, l.start_date DESC LIMIT 10`,
    [orgId, by.unit ?? null, by.tenant ?? null],
  );
}

/**
 * The rent roll for one month: every lease active in it, its invoice, what
 * has been paid and what's left. `today` and `graceDays` decide "overdue".
 */
export async function rentRoll(q: Query, orgId: string, period: string, today: string, graceDays: number): Promise<RentRollRow[]> {
  return q<RentRollRow>(
    `WITH b AS (${INVOICE_BALANCES} AND i.period = $2::date AND i.status = 'issued')
     SELECT l.lease_id::int, b.invoice_id::int, p.name AS property, u.label AS unit, r.full_name AS tenant,
            l.monthly_rent::float8 AS rent, b.due_date::text, coalesce(b.paid, 0)::float8 AS paid,
            coalesce(b.amount - b.paid, 0)::float8 AS balance,
            CASE WHEN b.invoice_id IS NOT NULL AND b.amount > b.paid AND $3::date > b.due_date + $4::int
                 THEN ($3::date - b.due_date)::int ELSE 0 END AS days_overdue,
            CASE WHEN b.invoice_id IS NULL THEN 'not invoiced'
                 WHEN b.paid >= b.amount THEN 'paid'
                 WHEN $3::date > b.due_date + $4::int THEN 'overdue'
                 WHEN b.paid > 0 THEN 'part paid'
                 ELSE 'due' END AS status
     FROM leases l
     JOIN units u ON u.org_id = l.org_id AND u.unit_id = l.unit_id
     JOIN properties p ON p.org_id = u.org_id AND p.property_id = u.property_id
     JOIN renters r ON r.org_id = l.org_id AND r.renter_id = l.renter_id
     LEFT JOIN b ON b.lease_id = l.lease_id
     WHERE l.org_id = $1 AND l.start_date <= ($2::date + interval '1 month' - interval '1 day')
       AND (l.status = 'active' OR l.ended_on >= $2::date)
     ORDER BY (CASE WHEN b.invoice_id IS NOT NULL AND b.amount > b.paid AND $3::date > b.due_date + $4::int THEN 0 ELSE 1 END),
              p.name, u.label`,
    [orgId, periodStart(period), today, graceDays],
  );
}

/** Arrears: every issued invoice with a balance, past due plus grace, oldest first. */
export async function arrears(q: Query, orgId: string, today: string, graceDays: number, limit: number) {
  return q<{ invoice_id: number; lease_id: number; tenant: string; unit: string; period: string; balance: number; days_overdue: number }>(
    `SELECT b.invoice_id::int, b.lease_id::int, r.full_name AS tenant, p.name || ' ' || u.label AS unit,
            to_char(b.period, 'YYYY-MM') AS period, (b.amount - b.paid)::float8 AS balance, ($2::date - b.due_date)::int AS days_overdue
     FROM (${INVOICE_BALANCES}) b
     JOIN leases l ON l.org_id = b.org_id AND l.lease_id = b.lease_id
     JOIN units u ON u.org_id = l.org_id AND u.unit_id = l.unit_id
     JOIN properties p ON p.org_id = u.org_id AND p.property_id = u.property_id
     JOIN renters r ON r.org_id = l.org_id AND r.renter_id = l.renter_id
     WHERE b.status = 'issued' AND b.amount > b.paid AND $2::date > b.due_date + $3::int
     ORDER BY b.due_date, r.full_name LIMIT $4`,
    [orgId, today, graceDays, limit],
  );
}

export type IssuedInvoice = { invoice_id: number; lease_id: number; due_date: string; amount: number };

/** Issues the month's invoice for every active lease that doesn't have one. Safe to run twice. */
export async function issueInvoices(q: Query, orgId: string, period: string): Promise<{ issued: IssuedInvoice[]; already: number }> {
  const start = periodStart(period);
  const issued = await q<IssuedInvoice>(
    `INSERT INTO rent_invoices (org_id, lease_id, period, amount, due_date)
     SELECT l.org_id, l.lease_id, $2::date, l.monthly_rent, $2::date + (l.due_day - 1)
     FROM leases l
     WHERE l.org_id = $1 AND l.status = 'active' AND l.start_date <= ($2::date + interval '1 month' - interval '1 day')
     ON CONFLICT (org_id, lease_id, period) DO NOTHING
     RETURNING invoice_id::int, lease_id::int, due_date::text, amount::float8`,
    [orgId, start],
  );
  const [count] = await q<{ n: number }>(
    "SELECT count(*)::int AS n FROM rent_invoices WHERE org_id = $1 AND period = $2::date",
    [orgId, start],
  );
  return { issued, already: (count?.n ?? 0) - issued.length };
}

export type InvoiceState = { invoice_id: number; lease_id: number; status: string; amount: number; paid: number; due_date: string; tenant: string; unit: string };

export async function getInvoice(q: Query, orgId: string, invoiceId: number): Promise<InvoiceState | null> {
  const [row] = await q<InvoiceState>(
    `SELECT b.invoice_id::int, b.lease_id::int, b.status, b.amount::float8, b.paid::float8, b.due_date::text,
            r.full_name AS tenant, p.name || ' ' || u.label AS unit
     FROM (${INVOICE_BALANCES} AND i.invoice_id = $2) b
     JOIN leases l ON l.org_id = b.org_id AND l.lease_id = b.lease_id
     JOIN units u ON u.org_id = l.org_id AND u.unit_id = l.unit_id
     JOIN properties p ON p.org_id = u.org_id AND p.property_id = u.property_id
     JOIN renters r ON r.org_id = l.org_id AND r.renter_id = l.renter_id`,
    [orgId, invoiceId],
  );
  return row ?? null;
}

export type NewPayment = { orgId: string; invoiceId: number; amount: number; paidOn: string; method: string; reference: string | null; importId: string | null; by: string };

/** Throws a unique violation (23505) if the bank reference was already recorded. */
export async function recordPayment(q: Query, p: NewPayment): Promise<number> {
  const [row] = await q<{ payment_id: number }>(
    `INSERT INTO payments (org_id, invoice_id, amount, paid_on, method, reference, import_id, recorded_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING payment_id::int`,
    [p.orgId, p.invoiceId, p.amount, p.paidOn, p.method, p.reference, p.importId, p.by],
  );
  return row!.payment_id;
}

/** Voids an invoice that has no payments. Returns false if it doesn't exist, is void, or has payments. */
export async function voidInvoice(q: Query, orgId: string, invoiceId: number, reason: string): Promise<boolean> {
  const rows = await q(
    `UPDATE rent_invoices i SET status = 'void', void_reason = $3
     WHERE i.org_id = $1 AND i.invoice_id = $2 AND i.status = 'issued'
       AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.org_id = i.org_id AND p.invoice_id = i.invoice_id)
     RETURNING invoice_id`,
    [orgId, invoiceId, reason],
  );
  return rows.length === 1;
}
