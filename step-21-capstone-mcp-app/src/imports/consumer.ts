/**
 * The bank statement import consumer (Cloudflare Queues, in the same Worker
 * as /mcp). import_bank_statement records the import and queues the rows in
 * batches; this matches each row to an open rent invoice and records the
 * payment, or says why it couldn't.
 *
 * Matching, most certain first:
 *   1. "INV-<number>" in the description names the invoice;
 *   2. else exactly ONE open invoice whose tenant's name or unit label is in
 *      the description and whose balance equals the amount.
 * Anything else is reported (unmatched, or more than the balance) for a
 * person to record by hand. A bank reference already recorded is a
 * "duplicate": importing the same statement twice can't pay twice.
 *
 * Run-time checks (the work runs after the request that started it): the
 * starter must still be a manager of the company, and the company's plan
 * must not have gone down since the import began. Every write is in the
 * company named by the message's envelope, under row-level security; a
 * message for an import that isn't this company's and this user's writes nothing.
 * Delivery is at least once, so every step is idempotent.
 */
import { z } from "zod";
import { findMembership } from "../auth/membership";
import { type PlanId, billingDb, freshPlan, planStillCovers } from "../billing/plans";
import type { Query } from "../db/postgres";
import { logLine } from "../security/redact";
import { isTenantEnvelope, type TenantEnvelope } from "../tenant/context";
import { databaseFor, findPlacement } from "../tenant/router";
import { type StatementRow, parseAmount, parseDate } from "./csv";

export type ImportMessage = { envelope: TenantEnvelope; importId: string; rows: StatementRow[] };

const rowSchema = z.object({
  row_no: z.number().int().positive(),
  date: z.string().max(40),
  amount: z.string().max(40),
  reference: z.string().max(200),
  description: z.string().max(500),
});
const messageSchema = z.object({
  envelope: z.custom<TenantEnvelope>(isTenantEnvelope),
  importId: z.string().regex(/^imp_[a-z0-9]{12,40}$/),
  rows: z.array(rowSchema).min(1).max(500),
});

/** Who may import statements: managers (admins), as the tool. */
const MAY_IMPORT = new Set(["admin"]);
const RETRY_DELAY_SECONDS = 10;
const INVOICE_REF = /\bINV[- ]?(\d{1,12})\b/i;

type Outcome = {
  row_no: number;
  status: "matched" | "unmatched" | "duplicate" | "failed";
  reference: string | null;
  invoice_id: number | null;
  reason: string | null;
};

type OpenInvoice = { invoice_id: number; balance: number; tenant: string; unit: string };

const OPEN_INVOICES = `
  SELECT i.invoice_id::int, (i.amount - coalesce(sum(p.amount), 0))::float8 AS balance,
         r.full_name AS tenant, u.label AS unit
  FROM rent_invoices i
  JOIN leases l ON l.org_id = i.org_id AND l.lease_id = i.lease_id
  JOIN renters r ON r.org_id = l.org_id AND r.renter_id = l.renter_id
  JOIN units u ON u.org_id = l.org_id AND u.unit_id = l.unit_id
  LEFT JOIN payments p ON p.org_id = i.org_id AND p.invoice_id = i.invoice_id
  WHERE i.org_id = $1 AND i.status = 'issued'
  GROUP BY i.invoice_id, i.amount, r.full_name, u.label
  HAVING i.amount > coalesce(sum(p.amount), 0)`;

/** Finds the invoice a statement row pays, or says why not. Pure apart from the reads. */
async function matchRow(query: Query, orgId: string, row: StatementRow, amount: number): Promise<{ invoice: OpenInvoice } | { reason: string }> {
  const open = await query<OpenInvoice>(OPEN_INVOICES, [orgId]);
  const named = INVOICE_REF.exec(row.description);
  if (named) {
    const invoice = open.find((i) => i.invoice_id === Number(named[1]));
    if (invoice === undefined) return { reason: `INV-${named[1]} isn't an open invoice of this company` };
    if (amount > invoice.balance) return { reason: `${amount} is more than INV-${named[1]}'s balance of ${invoice.balance}; record it by hand` };
    return { invoice };
  }
  const text = row.description.toLowerCase();
  const mentioned = (i: OpenInvoice) =>
    text.includes(i.tenant.toLowerCase()) || new RegExp(`(^|[^a-z0-9])${i.unit.toLowerCase().replace(/[^a-z0-9]/g, ".")}([^a-z0-9]|$)`).test(text);
  const candidates = open.filter((i) => mentioned(i) && Math.abs(i.balance - amount) < 0.005);
  if (candidates.length === 1) return { invoice: candidates[0]! };
  if (candidates.length > 1) return { reason: `${candidates.length} open invoices match this payment; record it by hand` };
  return { reason: "no open invoice names this tenant or unit with that balance; record it by hand" };
}

async function processRow(query: Query, orgId: string, importId: string, row: StatementRow, by: string): Promise<Outcome> {
  const base = { row_no: row.row_no, reference: row.reference.slice(0, 80) || null, invoice_id: null };
  const amount = parseAmount(row.amount);
  if (amount === null) return { ...base, status: "failed", reason: `amount "${row.amount.slice(0, 20)}" isn't a positive number (money in only)` };
  const paidOn = parseDate(row.date, new Date());
  if (paidOn === null) return { ...base, status: "failed", reason: `date "${row.date.slice(0, 20)}" isn't a past YYYY-MM-DD date` };
  if (base.reference === null) return { ...base, status: "failed", reason: "no bank reference" };

  // A reference already recorded (an earlier import, or an earlier row of this
  // one) is a duplicate, checked first: once it has paid its invoice, that
  // invoice is no longer open and the row would otherwise look "unmatched".
  const [seen] = await query<{ invoice_id: number }>("SELECT invoice_id::int FROM payments WHERE org_id = $1 AND reference = $2", [orgId, base.reference]);
  if (seen !== undefined) return { ...base, status: "duplicate", reason: `reference ${base.reference} was already recorded (INV-${seen.invoice_id})` };

  const match = await matchRow(query, orgId, row, amount);
  if ("reason" in match) return { ...base, status: "unmatched", reason: match.reason };
  // The reference is unique per company: a statement imported twice pays once.
  const paid = await query(
    `INSERT INTO payments (org_id, invoice_id, amount, paid_on, method, reference, import_id, recorded_by)
     VALUES ($1, $2, $3, $4, 'bank', $5, $6, $7)
     ON CONFLICT (org_id, reference) DO NOTHING RETURNING payment_id`,
    [orgId, match.invoice.invoice_id, amount, paidOn, base.reference, importId, by],
  );
  if (paid.length === 0) return { ...base, status: "duplicate", invoice_id: null, reason: `reference ${base.reference} was already recorded` };
  return { ...base, status: "matched", invoice_id: match.invoice.invoice_id, reason: null };
}

async function recordRows(query: Query, orgId: string, importId: string, outcomes: Outcome[]): Promise<void> {
  if (outcomes.length === 0) return;
  await query(
    `INSERT INTO import_rows (org_id, import_id, row_no, status, reference, invoice_id, reason)
     SELECT $1, $2, t.row_no, t.status, t.reference, t.invoice_id, t.reason
     FROM unnest($3::int[], $4::text[], $5::text[], $6::bigint[], $7::text[]) AS t(row_no, status, reference, invoice_id, reason)
     ON CONFLICT (org_id, import_id, row_no) DO NOTHING`,
    [
      orgId,
      importId,
      outcomes.map((o) => o.row_no),
      outcomes.map((o) => o.status),
      outcomes.map((o) => o.reference),
      outcomes.map((o) => o.invoice_id),
      outcomes.map((o) => o.reason?.slice(0, 300) ?? null),
    ],
  );
}

/** Marks an import done once every row has an outcome. Safe to call any number of times. */
async function finishIfComplete(query: Query, orgId: string, importId: string): Promise<void> {
  await query(
    `UPDATE imports SET status = 'done', finished_at = now()
     WHERE org_id = $1 AND import_id = $2 AND status = 'queued'
       AND total_rows = (SELECT count(*) FROM import_rows WHERE org_id = $1 AND import_id = $2)`,
    [orgId, importId],
  );
}

/** One message. Resolves when it is finished with (ack); throws only for failures worth retrying. */
export async function handleImportMessage(env: Env, message: ImportMessage, deadLettered: boolean): Promise<string> {
  const { envelope, importId } = message;
  const placement = await findPlacement(env, envelope.orgId);
  const db = databaseFor(env, { orgId: envelope.orgId, database: placement.database });
  // Re-checked now, not when the import began: role from D1, plan from Neon (not the cache).
  const [membership, plan] = await Promise.all([
    findMembership(env.AUTH_DB, envelope.userId, envelope.orgId),
    freshPlan(billingDb(env, envelope), envelope.orgId),
  ]);

  return db.run(
    async (query) => {
      const [found] = await query<{ status: string; started_by: string; plan_at_start: PlanId }>(
        "SELECT status, started_by, plan_at_start FROM imports WHERE org_id = $1 AND import_id = $2",
        [envelope.orgId, importId],
      );
      if (found === undefined || found.started_by !== envelope.userId) {
        logLine("warn", "import message refused: no such import for this company and user", { requestId: envelope.requestId });
        return "ignored";
      }
      if (found.status !== "queued") return `already ${found.status}`;

      const refusal =
        membership === null
          ? "the person who started it is no longer a member of the company"
          : !MAY_IMPORT.has(membership.role)
            ? `the person who started it is now a ${membership.role}, and only managers may import statements`
            : !planStillCovers(found.plan_at_start, plan)
              ? `the company's plan changed from ${found.plan_at_start} to ${plan.plan_id} after the import was started`
              : null;
      if (refusal !== null) {
        await query(
          `UPDATE imports SET status = 'refused', refused_reason = $3, finished_at = now()
           WHERE org_id = $1 AND import_id = $2 AND status = 'queued'`,
          [envelope.orgId, importId, `Stopped: ${refusal}.`],
        );
        logLine("warn", "import refused at run time", { requestId: envelope.requestId, reason: refusal });
        return "refused";
      }

      // Rows an earlier delivery already handled are skipped (at-least-once delivery).
      const done = new Set(
        (await query<{ row_no: number }>("SELECT row_no FROM import_rows WHERE org_id = $1 AND import_id = $2", [envelope.orgId, importId])).map(
          (r) => r.row_no,
        ),
      );
      const outcomes: Outcome[] = [];
      for (const row of message.rows) {
        if (done.has(row.row_no)) continue;
        outcomes.push(
          deadLettered
            ? { row_no: row.row_no, status: "failed", reference: row.reference.slice(0, 80) || null, invoice_id: null, reason: "couldn't be processed after several attempts; import it again" }
            : await processRow(query, envelope.orgId, importId, row, envelope.userId),
        );
      }
      await recordRows(query, envelope.orgId, importId, outcomes);
      await finishIfComplete(query, envelope.orgId, importId);
      return deadLettered ? "dead-lettered" : "processed";
    },
    { readOnly: false },
  );
}

/** The queue() handler: one batch from bank-imports or its dead-letter queue. */
export async function consumeImports(batch: MessageBatch<unknown>, env: Env): Promise<void> {
  const deadLettered = batch.queue.endsWith("-dlq");
  for (const message of batch.messages) {
    const parsed = messageSchema.safeParse(message.body);
    if (!parsed.success) {
      logLine("error", "malformed import message dropped", { queue: batch.queue, id: message.id });
      message.ack();
      continue;
    }
    try {
      const outcome = await handleImportMessage(env, parsed.data, deadLettered);
      logLine("info", "import message", { outcome, requestId: parsed.data.envelope.requestId, rows: parsed.data.rows.length });
      message.ack();
    } catch (error) {
      logLine("error", "import message failed, will retry", {
        requestId: parsed.data.envelope.requestId,
        attempts: message.attempts,
        error: (error as Error).message,
      });
      message.retry({ delaySeconds: RETRY_DELAY_SECONDS * message.attempts });
    }
  }
}
