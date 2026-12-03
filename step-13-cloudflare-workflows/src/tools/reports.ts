import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { APPROVAL_EVENT, type ApprovalEvent, type ReportParams, type ReportSummary } from "../reports/workflow";
import { type TenantContext, envelopeFor } from "../tenant/context";
import type { TenantDatabase } from "../tenant/router";
import { adminOnly } from "./company";
import { toolError, toolResult } from "./results";
import { handled } from "./sales";

const reportIdSchema = z.string().regex(/^rpt_[a-z0-9]{12,40}$/, "A report run ID like rpt_3f9c2a71b0e4d8a6c1d2");
const STATUSES = ["running", "awaiting_approval", "published", "refused", "expired", "failed"] as const;
const THIS_YEAR = () => new Date().getUTCFullYear();

type ReportRow = {
  report_id: string;
  year: number;
  status: (typeof STATUSES)[number];
  current_step: string;
  summary: ReportSummary | null;
  reason: string | null;
  started_by: string;
  created_at: string;
};

const summarySchema = z.object({
  year: z.number(),
  orders: z.number(),
  revenue: z.number(),
  months: z.array(z.object({ month: z.string(), orders: z.number(), revenue: z.number() })),
  top_products: z.array(z.object({ name: z.string(), revenue: z.number(), orders: z.number(), units: z.number() })),
  top_customers: z.array(z.object({ name: z.string(), revenue: z.number(), orders: z.number(), units: z.number() })),
});

/** One report of THE CALLER'S COMPANY (RLS + org_id), by ID or the latest. */
async function findReport(db: TenantDatabase, orgId: string, reportId?: string): Promise<ReportRow | null> {
  const [row] = await db.run((query) =>
    query<ReportRow>(
      `SELECT report_id, year, status, current_step, summary, reason, started_by,
              to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at
       FROM sales_reports WHERE org_id = $1 AND ($2::text IS NULL OR report_id = $2)
       ORDER BY created_at DESC LIMIT 1`,
      [orgId, reportId ?? null],
    ),
  );
  return row ?? null;
}

function describe(row: ReportRow, workflowStatus: string | null): string {
  const s = row.summary;
  const head = `Report ${row.report_id} (${row.year}): ${row.status.replaceAll("_", " ")}, step "${row.current_step}"` +
    (workflowStatus ? ` (workflow: ${workflowStatus})` : "") + ".";
  const body = s
    ? `\nRevenue ${s.revenue} from ${s.orders} order(s). Top product: ${s.top_products[0]?.name ?? "n/a"}; ` +
      `top customer: ${s.top_customers[0]?.name ?? "n/a"}.`
    : "";
  const next =
    row.status === "awaiting_approval"
      ? "\nIt waits for an admin's approval (approve_report) before it is published."
      : row.reason
        ? `\n${row.reason}`
        : "";
  return head + body + next;
}

/**
 * Year-end sales reports on Cloudflare Workflows. Every run is recorded in the
 * company's own sales_reports table BEFORE the Workflow instance is created,
 * and every tool finds a run through that table first: a run ID from another
 * company is "not found" before the Workflow is ever asked about it.
 */
export function registerReportTools(server: McpServer, db: TenantDatabase, ctx: TenantContext): void {
  server.registerTool(
    "start_sales_report",
    {
      title: "Start a year-end sales report",
      description:
        "Start building the company's sales report for one year, as a background job that reads " +
        "the year month by month, computes totals by month, product and customer, and then waits " +
        "for an admin's approval before it is published. Returns a run ID at once; check it with " +
        "get_report_status.",
      inputSchema: z.object({
        year: z.number().int().min(2000).max(2100).optional().describe("Defaults to the current year."),
      }),
      outputSchema: z.object({ report_id: z.string(), year: z.number(), status: z.string() }),
      // It starts a new run each time; it changes no existing data.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    handled("start_sales_report", async ({ year }) => {
      const reportYear = year ?? THIS_YEAR();
      const reportId = `rpt_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;
      // The company's own record first, so every later lookup starts from it.
      await db.run(
        (query) =>
          query("INSERT INTO sales_reports (org_id, report_id, started_by, year) VALUES ($1, $2, $3, $4)", [
            ctx.orgId, reportId, ctx.userId, reportYear,
          ]),
        { readOnly: false },
      );
      const params: ReportParams = { envelope: envelopeFor(ctx), reportId, year: reportYear };
      try {
        await env.SALES_REPORT.create({ id: reportId, params });
      } catch (error) {
        await db.run(
          (query) =>
            query(
              `UPDATE sales_reports SET status = 'failed', current_step = 'failed', reason = $3, updated_at = now()
               WHERE org_id = $1 AND report_id = $2`,
              [ctx.orgId, reportId, "The background job couldn't be started; try again."],
            ),
          { readOnly: false },
        );
        throw error;
      }
      return toolResult(
        `Started the ${reportYear} sales report (run ${reportId}). It runs in the background; check it with get_report_status.`,
        { report_id: reportId, year: reportYear, status: "running" },
      );
    }),
  );

  server.registerTool(
    "get_report_status",
    {
      title: "Check a sales report",
      description:
        "Show where a sales report run is: its status, its current step, any error, and when it's " +
        "built, a short summary (revenue, orders, top products and customers). Leave report_id out " +
        "for the company's latest report.",
      inputSchema: z.object({ report_id: reportIdSchema.optional() }),
      outputSchema: z.object({
        report_id: z.string(),
        year: z.number(),
        status: z.enum(STATUSES),
        current_step: z.string(),
        workflow_status: z.string().nullable(),
        reason: z.string().nullable(),
        summary: summarySchema.nullable(),
        created_at: z.string(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    handled("get_report_status", async ({ report_id }) => {
      const row = await findReport(db, ctx.orgId, report_id);
      if (row === null) {
        return toolError(
          report_id === undefined
            ? `${ctx.companyName} has no sales reports yet. Start one with start_sales_report.`
            : `No report ${report_id} in ${ctx.companyName}.`,
        );
      }
      // Only now, for a run the company's own table vouched for, ask the Workflow.
      let workflowStatus: string | null = null;
      try {
        workflowStatus = (await (await env.SALES_REPORT.get(row.report_id)).status()).status;
      } catch {
        workflowStatus = null; // the instance is gone (old, or deleted): the table still knows
      }
      const { started_by: _startedBy, ...rest } = row;
      return toolResult(describe(row, workflowStatus), { ...rest, workflow_status: workflowStatus });
    }),
  );

  server.registerTool(
    "approve_report",
    {
      title: "Approve a sales report",
      description:
        "Approve a finished sales report so it is published. Admin only, and only for a report that " +
        "is waiting for approval. Confirm with the user first.",
      inputSchema: z.object({ report_id: reportIdSchema }),
      outputSchema: z.object({ report_id: z.string(), sent: z.boolean() }),
      // Approving twice does nothing more: the run takes the first approval.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    handled("approve_report", async ({ report_id }) => {
      if (ctx.role !== "admin") return adminOnly(ctx, "approve_report");
      const row = await findReport(db, ctx.orgId, report_id);
      if (row === null) return toolError(`No report ${report_id} in ${ctx.companyName}.`);
      if (row.status !== "awaiting_approval") {
        return toolError(
          `Report ${report_id} is ${row.status.replaceAll("_", " ")}, not waiting for approval` +
            (row.status === "running" ? "; check again when it's built." : "."),
        );
      }
      const event: ApprovalEvent = { approverId: ctx.userId, requestId: ctx.requestId };
      await (await env.SALES_REPORT.get(report_id)).sendEvent({ type: APPROVAL_EVENT, payload: event });
      return toolResult(
        `Approval sent for report ${report_id}. It is published once the job confirms you are still an admin; check it with get_report_status.`,
        { report_id, sent: true },
      );
    }),
  );
}
