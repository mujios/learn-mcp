/**
 * RentReminderWorkflow: one durable run per rent invoice (Cloudflare
 * Workflows, step 13), started when invoices are issued.
 *
 *   1. check the run is this company's and this user's, and the plan
 *   2. sleep until the due date plus the company's grace days
 *   3. still owed? emit rent.overdue (once), record reminder 1
 *   4. wait up to reminder_every_days, or until a payment is recorded
 *      (record_payment and the bank import send the "payment" event)
 *   5. repeat up to max_reminders, stopping as soon as it is paid or voided
 *
 * Every wait and step is saved: a deploy or a crash resumes where it was.
 * What a reminder IS: a record the staff see (get_reminder_status, the rent
 * roll) and a rent.overdue event that a company can wire to SMS or WhatsApp
 * through an events webhook. This server sends no messages itself.
 *
 * Run-time checks, before every reminder (each one is a write and an event
 * the agency may turn into a message): the starter is still a member AND
 * still a manager (from D1, now, not from when the run began), the
 * company's plan from Neon (a cancellation stops the run), and the
 * invoice's own state. A failed check stops the run with the reason.
 * Every read and write is as the run's company, under row-level security.
 */
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { findMembership } from "../auth/membership";
import { type PlanId, billingDb, freshPlan, planStillCovers } from "../billing/plans";
import { emitEvent } from "../events/emit";
import { readSettings } from "../settings/settings";
import { type DatabaseBinding, type TenantEnvelope, isTenantEnvelope } from "../tenant/context";
import { databaseFor, findPlacement } from "../tenant/router";

export type ReminderParams = { envelope: TenantEnvelope; runId: string; invoiceId: number };
/** The roles that may run reminders: the same as may issue invoices (managers). */
const MAY_REMIND = new Set(["admin"]);
/** Sent to a run when a payment is recorded for its invoice: it re-checks at once. */
export const PAYMENT_EVENT = "payment";
export type PaymentNotice = { invoiceId: number; requestId: string };

const DB_RETRIES = { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "1 minute" } as const;
const DAY_MS = 86_400_000;

export function newReminderRunId(): string {
  return `rem_${crypto.randomUUID().replaceAll("-", "")}`;
}

type InvoiceNow = { status: string; balance: number; due_date: string; tenant: string; unit: string; period: string };

export class RentReminderWorkflow extends WorkflowEntrypoint<Env, ReminderParams> {
  async run(event: Readonly<WorkflowEvent<ReminderParams>>, step: WorkflowStep) {
    const { envelope, runId, invoiceId } = event.payload;
    if (!isTenantEnvelope(envelope)) throw new NonRetryableError("The run has no valid tenant envelope");
    const orgId = envelope.orgId;
    const db = (database: DatabaseBinding) => databaseFor(this.env, { orgId, database });
    const mark = (database: DatabaseBinding, status: string, lastStep: string, extra: { sent?: number; reason?: string } = {}) =>
      db(database).run(
        (q) =>
          q(
            `UPDATE rent_reminders SET status = $3, last_step = $4, reminders_sent = coalesce($5, reminders_sent),
               reason = coalesce($6, reason), updated_at = now()
             WHERE org_id = $1 AND run_id = $2`,
            [orgId, runId, status, lastStep, extra.sent ?? null, extra.reason ?? null],
          ),
        { readOnly: false },
      );
    const invoiceNow = (database: DatabaseBinding) =>
      db(database).run(async (q) => {
        const [row] = await q<InvoiceNow>(
          `SELECT i.status, (i.amount - coalesce((SELECT sum(p.amount) FROM payments p WHERE p.org_id = i.org_id AND p.invoice_id = i.invoice_id), 0))::float8 AS balance,
                  i.due_date::text, r.full_name AS tenant, pr.name || ' ' || u.label AS unit, to_char(i.period, 'YYYY-MM') AS period
           FROM rent_invoices i
           JOIN leases l ON l.org_id = i.org_id AND l.lease_id = i.lease_id
           JOIN renters r ON r.org_id = l.org_id AND r.renter_id = l.renter_id
           JOIN units u ON u.org_id = l.org_id AND u.unit_id = l.unit_id
           JOIN properties pr ON pr.org_id = u.org_id AND pr.property_id = u.property_id
           WHERE i.org_id = $1 AND i.invoice_id = $2`,
          [orgId, invoiceId],
        );
        return row ?? null;
      });
    /**
     * Stops the run if the authority behind it is gone: the starter was removed
     * or demoted, or the company's plan went down (step 20). Read fresh each
     * time, never from when the run began. Returns the reason, or null.
     */
    const authorityStop = async (database: DatabaseBinding, planAtStart: PlanId): Promise<string | null> => {
      const [membership, plan] = await Promise.all([
        findMembership(this.env.AUTH_DB, envelope.userId, orgId),
        freshPlan(billingDb(this.env, envelope), orgId),
      ]);
      const why =
        membership === null
          ? "the manager who started them is no longer a member of the company"
          : !MAY_REMIND.has(membership.role)
            ? `the person who started them is now a ${membership.role}, and only managers may run reminders`
            : !planStillCovers(planAtStart, plan)
              ? `the company's plan changed from ${planAtStart} to ${plan.plan_id}`
              : null;
      if (why === null) return null;
      const reason = `Stopped: ${why} after reminders were started.`;
      await mark(database, "stopped", "stopped", { reason });
      return reason;
    };
    /** Paid or voided means the run is over. */
    const settled = async (database: DatabaseBinding): Promise<string | null> => {
      const invoice = await invoiceNow(database);
      if (invoice === null || invoice.status === "void") {
        await mark(database, "stopped", "invoice voided", { reason: "The invoice was voided." });
        return "void";
      }
      if (invoice.balance <= 0) {
        await mark(database, "paid", "paid in full");
        return "paid";
      }
      return null;
    };

    // 1. Is this run really this company's and this user's? Which database, which plan, which rules?
    const setup = await step.do("check the run", DB_RETRIES, async () => {
      const placement = await findPlacement(this.env, orgId);
      const [row] = await db(placement.database).run((q) =>
        q<{ started_by: string; plan_at_start: PlanId; invoice_id: number; due_date: string }>(
          `SELECT r.started_by, r.plan_at_start, r.invoice_id::int, i.due_date::text
           FROM rent_reminders r JOIN rent_invoices i ON i.org_id = r.org_id AND i.invoice_id = r.invoice_id
           WHERE r.org_id = $1 AND r.run_id = $2`,
          [orgId, runId],
        ),
      );
      if (row === undefined || row.started_by !== envelope.userId || row.invoice_id !== invoiceId) {
        throw new NonRetryableError("No such reminder run for this company and user");
      }
      const settings = await readSettings(this.env.CACHE, db(placement.database), envelope);
      return {
        database: placement.database,
        planAtStart: row.plan_at_start,
        overdueAt: Date.parse(`${row.due_date}T00:00:00Z`) + (settings.grace_days + 1) * DAY_MS,
        every: settings.reminder_every_days,
        max: settings.max_reminders,
      };
    });
    const { database, planAtStart } = setup;
    const stoppedAtStart = await step.do("check the plan", DB_RETRIES, () => authorityStop(database, planAtStart));
    if (stoppedAtStart !== null) return { status: "stopped", reason: stoppedAtStart };

    // 2. Wait until it would be overdue (a durable sleep: no Worker runs meanwhile).
    await step.do("waiting until overdue", DB_RETRIES, () =>
      mark(database, "waiting", `waiting until ${new Date(setup.overdueAt).toISOString().slice(0, 10)}`).then(() => true),
    );
    if (setup.overdueAt > Date.now()) await step.sleepUntil("until overdue", setup.overdueAt);

    // 3 to 5. Remind, wait, repeat.
    for (let n = 1; n <= setup.max; n++) {
      const outcome = await step.do(`check before reminder ${n}`, DB_RETRIES, async () => {
        const stop = (await authorityStop(database, planAtStart)) ?? (await settled(database));
        if (stop !== null) return { stop };
        const invoice = await invoiceNow(database);
        if (invoice === null) return { stop: "void" };
        if (n === 1) {
          // Once per invoice: the event ID makes a second emit a no-op.
          const settings = await readSettings(this.env.CACHE, db(database), envelope);
          await emitEvent(envelope, `rent.overdue:${invoiceId}`, "rent.overdue", {
            invoice_id: invoiceId,
            tenant: invoice.tenant,
            unit: invoice.unit,
            period: invoice.period,
            balance: invoice.balance,
            days_overdue: Math.max(0, Math.floor((Date.now() - Date.parse(`${invoice.due_date}T00:00:00Z`)) / DAY_MS)),
            currency: settings.currency,
          }, this.env.EVENTS);
        }
        await mark(database, "reminding", `reminder ${n} of ${setup.max} recorded (${invoice.balance} owed)`, { sent: n });
        return { stop: null };
      });
      if (outcome.stop !== null) return { status: outcome.stop === "paid" ? "paid" : "stopped", reason: outcome.stop };
      if (n === setup.max) break;
      try {
        // Wakes early when a payment is recorded for this invoice.
        await step.waitForEvent<PaymentNotice>(`wait after reminder ${n}`, { type: PAYMENT_EVENT, timeout: `${setup.every} days` });
      } catch {
        // No payment in the wait: carry on to the next reminder.
      }
    }

    const final = await step.do("final check", DB_RETRIES, async () => {
      const stop = await settled(database);
      if (stop !== null) return stop;
      const invoice = await invoiceNow(database);
      await mark(database, "finished", "reminders finished", {
        reason: `${setup.max} reminder(s) recorded; ${invoice?.balance ?? 0} still owed. Follow up in person.`,
      });
      return "finished";
    });
    return { status: final };
  }
}
