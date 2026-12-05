/**
 * Starting a report run: the company's own row first, then the Workflow
 * instance. Shared by start_sales_report (step 13) and generate_sales_report
 * (the MCP task, step 14). When this resolves, the run is durable: a
 * tasks/get for its ID finds the row (the Tasks spec requires that before a
 * task handle is returned).
 */
import { env } from "cloudflare:workers";
import { type TenantContext, envelopeFor } from "../tenant/context";
import type { TenantDatabase } from "../tenant/router";
import type { ReportParams } from "./workflow";
import { inSpan } from "../observability/trace";
import type { PlanId } from "../billing/plans";

/**
 * 128 random bits: the Tasks spec says a task ID may act as a bearer token
 * for stored state, so it must be impossible to guess or enumerate (and we
 * never rely on that alone: every lookup is also scoped to the company).
 */
export function newReportId(): string {
  return `rpt_${crypto.randomUUID().replaceAll("-", "")}`;
}

export async function startReportRun(
  db: TenantDatabase,
  ctx: TenantContext,
  year: number,
  toYear: number = year,
  /** The plan the run starts on (step 20): a cancellation stops it at its next run-time check. */
  planAtStart: PlanId = "free",
): Promise<{ reportId: string; createdAt: string }> {
  const reportId = newReportId();
  const [row] = await db.run(
    (query) =>
      query<{ created_at: string }>(
        `INSERT INTO sales_reports (org_id, report_id, started_by, year, to_year, steps_total, plan_at_start)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at`,
        [ctx.orgId, reportId, ctx.userId, year, toYear, (toYear - year + 1) * 12, planAtStart],
      ),
    { readOnly: false },
  );
  const params: ReportParams = { envelope: envelopeFor(ctx), reportId, year, toYear };
  try {
    await inSpan("workflow create", { "workflow.name": "sales-report", "workflow.instance": reportId, "org.id": ctx.orgId }, () =>
      env.SALES_REPORT.create({ id: reportId, params }),
    );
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
  return { reportId, createdAt: row!.created_at };
}
