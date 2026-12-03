/**
 * SalesReportWorkflow: a year-end sales report as a Cloudflare Workflow,
 * defined and bound in the same Worker that serves /mcp.
 *
 * Durable execution: run() is a list of named steps. Each finished step's
 * result is SAVED; if the Worker crashes or is redeployed, the instance runs
 * run() again and every finished step returns its saved result instead of
 * running again. A failed step is retried (with backoff). So each step must
 * be idempotent: running it twice gives the same result.
 *
 *   1. check the request      the report row exists in THIS company, started by THIS user
 *   2. read YYYY-MM  (x12)    one month of orders per step: a page of the year
 *   3. compute the summary    pure arithmetic on the saved pages
 *   4. save the report        status -> awaiting_approval
 *   5. wait for approval      step.waitForEvent: the instance sleeps (no CPU,
 *                             no cost) until approve_report sends the event,
 *                             or 7 days pass
 *   6. publish                re-check the approver is STILL an admin and the
 *                             starter STILL a member, then publish (or refuse)
 *
 * The params are the step 7 tenant envelope plus the report: every step
 * reaches Neon through the tenant router for that company, under RLS.
 */
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { findMembership } from "../auth/membership";
import type { Query } from "../db/postgres";
import { type DatabaseBinding, type TenantEnvelope, isTenantEnvelope } from "../tenant/context";
import { databaseFor, findPlacement } from "../tenant/router";

export type ReportParams = { envelope: TenantEnvelope; reportId: string; year: number };
export type ApprovalEvent = { approverId: string; requestId: string };

export const APPROVAL_EVENT = "approval";
/** How long a finished report waits for an admin's approval before it expires. */
export const APPROVAL_TIMEOUT = "7 days";
const TOP = 5;

type Named = { name: string; revenue: number; orders: number; units: number };
export type MonthPage = { month: string; orders: number; revenue: number; products: Named[]; customers: Named[] };
export type ReportSummary = {
  year: number;
  orders: number;
  revenue: number;
  months: { month: string; orders: number; revenue: number }[];
  top_products: Named[];
  top_customers: Named[];
};

const round = (n: number) => Math.round(n * 100) / 100;
/** Retry a database step 3 times, waiting 5 s, 10 s, 20 s. */
const DB_RETRIES = { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "1 minute" } as const;

/** One month of a company's sales: a page of the year. Read-only and deterministic. */
export async function readMonth(query: Query, orgId: string, year: number, month: number): Promise<MonthPage> {
  const from = `${year}-${String(month).padStart(2, "0")}-01`;
  const to = month === 12 ? `${year + 1}-01-01` : `${year}-${String(month + 1).padStart(2, "0")}-01`;
  const groups = (by: string, join: string) =>
    query<Named>(
      `SELECT ${by} AS name, count(DISTINCT o.order_id)::int AS orders, sum(i.quantity)::int AS units,
              sum(i.quantity * i.unit_price)::float8 AS revenue
       FROM orders AS o
       JOIN order_items AS i ON i.org_id = o.org_id AND i.order_id = o.order_id
       ${join}
       WHERE o.org_id = $1 AND o.order_date >= $2 AND o.order_date < $3
       GROUP BY 1 ORDER BY revenue DESC, name`,
      [orgId, from, to],
    );
  const products = await groups("p.name", "JOIN products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id");
  const customers = await groups("c.name", "JOIN customers AS c ON c.org_id = o.org_id AND c.customer_id = o.customer_id");
  return {
    month: from.slice(0, 7),
    orders: customers.reduce((sum, c) => sum + c.orders, 0),
    revenue: round(customers.reduce((sum, c) => sum + c.revenue, 0)),
    products,
    customers,
  };
}

/** Pure: the year from its twelve pages. */
export function summarize(year: number, pages: MonthPage[]): ReportSummary {
  const total = (key: "products" | "customers") => {
    const sums = new Map<string, Named>();
    for (const page of pages) {
      for (const row of page[key]) {
        const sum = sums.get(row.name) ?? { name: row.name, revenue: 0, orders: 0, units: 0 };
        sums.set(row.name, { name: row.name, revenue: sum.revenue + row.revenue, orders: sum.orders + row.orders, units: sum.units + row.units });
      }
    }
    return [...sums.values()]
      .map((r) => ({ ...r, revenue: round(r.revenue) }))
      .sort((a, b) => b.revenue - a.revenue || a.name.localeCompare(b.name))
      .slice(0, TOP);
  };
  return {
    year,
    orders: pages.reduce((sum, p) => sum + p.orders, 0),
    revenue: round(pages.reduce((sum, p) => sum + p.revenue, 0)),
    months: pages.map((p) => ({ month: p.month, orders: p.orders, revenue: p.revenue })),
    top_products: total("products"),
    top_customers: total("customers"),
  };
}

export class SalesReportWorkflow extends WorkflowEntrypoint<Env, ReportParams> {
  async run(event: Readonly<WorkflowEvent<ReportParams>>, step: WorkflowStep) {
    const { envelope, reportId, year } = event.payload;
    if (!isTenantEnvelope(envelope)) throw new NonRetryableError("The run has no valid tenant envelope");
    const orgId = envelope.orgId;
    const db = (database: DatabaseBinding) => databaseFor(this.env, { orgId, database });
    /** Updates the report row (as that company): only while it is still in `from`. `set` is fixed text; values are $4, $5… */
    const mark = (database: DatabaseBinding, set: string, params: unknown[], from = "running") =>
      db(database).run(
        (query) =>
          query(
            `UPDATE sales_reports SET ${set}, updated_at = now()
             WHERE org_id = $1 AND report_id = $2 AND status = $3`,
            [orgId, reportId, from, ...params],
          ),
        { readOnly: false },
      );

    // 1. Which database, and is this run really this company's and this user's?
    const database = await step.do("check the request", DB_RETRIES, async () => {
      const placement = await findPlacement(this.env, orgId);
      const [row] = await db(placement.database).run((query) =>
        query<{ started_by: string }>("SELECT started_by FROM sales_reports WHERE org_id = $1 AND report_id = $2", [orgId, reportId]),
      );
      // Never retried: a run that doesn't match its company's table must not touch any data.
      if (row === undefined || row.started_by !== envelope.userId) {
        throw new NonRetryableError("No such report for this company and user");
      }
      return placement.database;
    });

    try {
      // 2. A year in pages: one saved step per month. A crash in May resumes at May.
      const pages: MonthPage[] = [];
      for (let month = 1; month <= 12; month++) {
        const label = `${year}-${String(month).padStart(2, "0")}`;
        pages.push(
          await step.do(`read ${label}`, DB_RETRIES, () =>
            // One transaction: show progress, then read the month.
            db(database).run(
              async (query) => {
                await query(
                  `UPDATE sales_reports SET current_step = $3, updated_at = now()
                   WHERE org_id = $1 AND report_id = $2 AND status = 'running'`,
                  [orgId, reportId, `reading ${label}`],
                );
                return readMonth(query, orgId, year, month);
              },
              { readOnly: false },
            ),
          ),
        );
      }

      // 3. Pure arithmetic on saved pages: the same pages always give the same summary.
      const summary = await step.do("compute the summary", async () => summarize(year, pages));

      // 4. Save it. Guarded by status = 'running', so a second run of this step changes nothing.
      await step.do("save the report", DB_RETRIES, () =>
        mark(database, "summary = $4::jsonb, status = 'awaiting_approval', current_step = 'waiting for approval'", [
          JSON.stringify(summary),
        ]).then(() => true),
      );
    } catch (error) {
      // A step ran out of retries: record it, so nobody waits for a report that won't come.
      await step.do("record the failure", DB_RETRIES, () =>
        mark(database, "status = 'failed', current_step = 'failed', reason = $4", [
          `A step failed after its retries: ${(error as Error).message}`.slice(0, 300),
        ]).then(() => true),
      );
      return { status: "failed" };
    }

    // 5. Wait for an admin. Waiting costs nothing: the instance is asleep until the event or the timeout.
    let approval: ApprovalEvent;
    try {
      approval = (await step.waitForEvent<ApprovalEvent>("wait for approval", { type: APPROVAL_EVENT, timeout: APPROVAL_TIMEOUT })).payload;
    } catch {
      await step.do("mark expired", DB_RETRIES, () =>
        mark(database, "status = 'expired', current_step = 'expired', reason = $4", [`No admin approved it within ${APPROVAL_TIMEOUT}.`], "awaiting_approval").then(() => true),
      );
      return { status: "expired" };
    }

    // 6. Authority is checked NOW, not when the report was started or approved.
    return step.do("publish", DB_RETRIES, async () => {
      const [approver, starter] = await Promise.all([
        findMembership(this.env.AUTH_DB, approval.approverId, orgId),
        findMembership(this.env.AUTH_DB, envelope.userId, orgId),
      ]);
      const lost =
        approver?.role !== "admin"
          ? "the approver is no longer an admin of the company"
          : starter === null
            ? "the person who started the report is no longer a member of the company"
            : null;
      if (lost !== null) {
        await mark(database, "status = 'refused', current_step = 'refused', reason = $4", [`Not published: ${lost}.`], "awaiting_approval");
        return { status: "refused", reason: lost };
      }
      await mark(
        database,
        "status = 'published', current_step = 'published', approved_by = $4, published_at = now()",
        [approval.approverId],
        "awaiting_approval",
      );
      return { status: "published" };
    });
  }
}
