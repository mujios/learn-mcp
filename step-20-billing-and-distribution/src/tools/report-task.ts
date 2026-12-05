import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { startReportRun } from "../reports/start";
import { SIZE_EVENT, type SizeAnswer } from "../reports/workflow";
import { TASK_HANDLE_META } from "../tasks/handle";
import { clientDeclaresTasks, taskHandle } from "../tasks/tasks";
import type { TenantContext } from "../tenant/context";
import type { TenantDatabase } from "../tenant/router";
import { WIDGET_URIS } from "../widgets/resources";
import { findReport } from "./reports";
import { toolError, toolResult } from "./results";
import { handled } from "./sales";
import { inSpan } from "../observability/trace";
import { heavyAdvice, heavyLimitReached, refundHeavyJobs, spendHeavyJobs } from "../billing/usage";

const MAX_YEARS = 3;

/**
 * generate_sales_report: the year-end report as an MCP TASK. A client that
 * declared the Tasks extension on this request gets a task handle at once
 * and follows it with tasks/get (and answers questions with tasks/update,
 * or cancels with tasks/cancel). A client that didn't gets an ordinary result
 * with the run ID, and follows it with get_report_status: the step 13 tools
 * are the fallback.
 */
export function registerReportTaskTool(server: McpServer, db: TenantDatabase, ctx: TenantContext): void {
  server.registerTool(
    "generate_sales_report",
    {
      title: "Generate a sales report (task)",
      description:
        "Build the company's sales report for a year, or up to three years, as a long-running " +
        "background job. A report over more than one year first asks the user to confirm its size. " +
        "In clients that support MCP Tasks it runs as a task (progress, questions and the result " +
        "come through the task); otherwise it returns a run ID to follow with get_report_status. " +
        "When it's built it waits for an admin's approval (approve_report) before it is published.",
      inputSchema: z
        .object({
          from_year: z.number().int().min(2000).max(2100).optional().describe("The first year; defaults to this year."),
          to_year: z.number().int().min(2000).max(2100).optional().describe("The last year; defaults to from_year."),
        })
        .refine((v) => (v.to_year ?? v.from_year ?? 0) >= (v.from_year ?? 0), "to_year can't be before from_year."),
      // It starts a new run each time; it changes no existing data.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGET_URIS.taskStatus }, "ui/resourceUri": WIDGET_URIS.taskStatus },
    },
    handled("generate_sales_report", async ({ from_year, to_year }, request) => {
      const from = from_year ?? new Date().getUTCFullYear();
      const to = to_year ?? from;
      if (to - from + 1 > MAX_YEARS) {
        return toolError(`A report covers at most ${MAX_YEARS} years; ${from} to ${to} is ${to - from + 1}. Ask for a shorter range.`);
      }
      // One heavy job per year (step 20), spent atomically; this tool already asks to confirm a multi-year run.
      const years = to - from + 1;
      const spend = await spendHeavyJobs(env, ctx, years);
      if (!spend.check.allowed) return heavyLimitReached(ctx, spend, years, await heavyAdvice(env, ctx, spend.plan));
      let started;
      try {
        started = await startReportRun(db, ctx, from, to, spend.plan.plan_id);
      } catch (error) {
        await refundHeavyJobs(env, ctx, years);
        throw error;
      }
      const { reportId, createdAt } = started;
      if (clientDeclaresTasks(request)) {
        // In place of a tool result: the task handle (Tasks spec, resultType
        // "task"). It rides in _meta and is swapped in at the HTTP edge
        // (src/tasks/handle.ts), because the SDK's tool layer can't return it yet.
        const handle = taskHandle(reportId, createdAt);
        return { ...toolResult(`Started report task ${reportId}.`, { report_id: reportId }), _meta: { [TASK_HANDLE_META]: handle } };
      }
      const span = to > from ? `${from}-${to}` : `${from}`;
      return toolResult(
        `Started the ${span} sales report (run ${reportId}) in the background.` +
          (to > from ? " It covers more than a year, so it will first ask the user to confirm its size (confirm_report_size)." : "") +
          " Follow it with get_report_status.",
        { report_id: reportId, year: from, to_year: to, status: "running" },
      );
    }),
  );

  // The fallback for clients without Tasks: the same answer tasks/update gives.
  server.registerTool(
    "confirm_report_size",
    {
      title: "Confirm a multi-year report",
      description:
        "Answer a multi-year report's question: build it (build: true) or not (build: false). Only the " +
        "person who started the report can answer, and only while get_report_status says it is " +
        "waiting for confirmation. Ask the user; never answer for them.",
      inputSchema: z.object({
        report_id: z.string().regex(/^rpt_[a-z0-9]{12,40}$/),
        build: z.boolean(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    handled("confirm_report_size", async ({ report_id, build }) => {
      const answered = await answerSizeQuestion(db, ctx, report_id, build);
      return answered.ok ? toolResult(answered.message, { report_id, build }) : toolError(answered.message);
    }),
  );
}

/** Sends the size answer to a report's Workflow, after checking who is answering and that a question is outstanding. */
export async function answerSizeQuestion(
  db: TenantDatabase,
  ctx: TenantContext,
  reportId: string,
  build: boolean,
): Promise<{ ok: boolean; message: string }> {
  const row = await findReport(db, ctx.orgId, reportId);
  if (row === null) return { ok: false, message: `No report ${reportId} in ${ctx.companyName}.` };
  if (row.status !== "awaiting_input") return { ok: false, message: `Report ${reportId} isn't waiting for a confirmation (it is ${row.status.replaceAll("_", " ")}).` };
  if (row.started_by !== ctx.userId) return { ok: false, message: "Only the person who started this report can answer its question." };
  const event: SizeAnswer = { accepted: build, userId: ctx.userId, requestId: ctx.requestId };
  await inSpan("workflow send event", { "workflow.name": "sales-report", "workflow.instance": reportId, "workflow.event": SIZE_EVENT }, async () =>
    (await env.SALES_REPORT.get(reportId)).sendEvent({ type: SIZE_EVENT, payload: event }),
  );
  return {
    ok: true,
    message: build ? `Confirmed: report ${reportId} carries on. Follow it with get_report_status.` : `Report ${reportId} won't be built; it is cancelled.`,
  };
}
