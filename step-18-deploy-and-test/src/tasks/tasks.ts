/**
 * The MCP Tasks extension (io.modelcontextprotocol/tasks, spec 2026-07-28)
 * over the step 13 sales-report Workflow.
 *
 *   tools/call generate_sales_report  -> a task handle (resultType "task")
 *   tasks/get    the task's state, mapped from the company's sales_reports row
 *   tasks/update answers to the task's inputRequests (the size confirmation)
 *   tasks/cancel terminate the Workflow run
 *
 * A task ID IS the Workflow instance ID, and every method finds it through
 * the CALLER'S COMPANY's table first (RLS + org_id): another company's task ID
 * is "not found" (-32602), exactly like one that never existed. There is no
 * tasks/list (the spec dropped it), so no caller can enumerate tasks either.
 */
import {
  MissingRequiredClientCapabilityError,
  type McpServer,
  ProtocolError,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import type { TenantContext } from "../tenant/context";
import type { TenantDatabase } from "../tenant/router";
import { answerSizeQuestion } from "../tools/report-task";
import { type ReportRow, describe, findReport, reportIdSchema } from "../tools/reports";
import { inSpan } from "../observability/trace";

export const TASKS_EXTENSION_ID = "io.modelcontextprotocol/tasks";
/** Suggested polling interval: a month of orders takes a second or two to read. */
const POLL_INTERVAL_MS = 3000;
const INVALID_PARAMS = -32602;
const CLIENT_CAPABILITIES_META = "io.modelcontextprotocol/clientCapabilities";

/**
 * Did THIS request's client declare the Tasks extension? On 2026-07-28 each
 * request carries its own client capabilities in _meta; the SDK lifts the
 * reserved keys into mcpReq.envelope (under their full names).
 */
export function clientDeclaresTasks(request: Pick<ServerContext, "mcpReq">): boolean {
  const envelope = request.mcpReq.envelope as Record<string, unknown> | undefined;
  const meta = request.mcpReq._meta as Record<string, unknown> | undefined;
  const capabilities = (envelope?.[CLIENT_CAPABILITIES_META] ?? meta?.[CLIENT_CAPABILITIES_META]) as
    | { extensions?: Record<string, unknown> }
    | undefined;
  return capabilities?.extensions?.[TASKS_EXTENSION_ID] !== undefined;
}

function requireTasks(request: Pick<ServerContext, "mcpReq">): void {
  if (!clientDeclaresTasks(request)) {
    throw new MissingRequiredClientCapabilityError({ requiredCapabilities: { extensions: { [TASKS_EXTENSION_ID]: {} } } });
  }
}

type TaskStatus = "working" | "input_required" | "completed" | "cancelled" | "failed";

/** The size question, as an elicitation form (inputRequests entry). */
function sizeQuestion(row: ReportRow) {
  const years = row.to_year - row.year + 1;
  return {
    method: "elicitation/create",
    params: {
      mode: "form",
      message:
        `This sales report covers ${years} years of orders (${row.year} to ${row.to_year}, ${years * 12} months to read). ` +
        "Build it?",
      requestedSchema: {
        type: "object",
        properties: { build: { type: "boolean", title: "Build the report", description: `Read all ${years * 12} months.` } },
        required: ["build"],
      },
    },
  };
}

/** The task's final tool result: what generate_sales_report would have returned. */
function finalResult(row: ReportRow) {
  const { started_by: _s, input_key: _k, ...data } = row;
  return {
    content: [{ type: "text", text: describe(row, null) }],
    structuredContent: data,
    // A report that couldn't be built is a tool-level error, not a protocol one,
    // so the task is "completed" with isError (the spec reserves "failed").
    isError: row.status === "failed",
  };
}

/** A report row as a spec-shaped DetailedTask. */
export function taskOf(row: ReportRow) {
  const status: TaskStatus =
    row.status === "running"
      ? "working"
      : row.status === "awaiting_input"
        ? "input_required"
        : row.status === "cancelled"
          ? "cancelled"
          : "completed";
  const progress = row.steps_total > 0 ? ` (${row.steps_done} of ${row.steps_total} months read)` : "";
  const task = {
    taskId: row.report_id,
    status,
    statusMessage:
      status === "working" ? `${row.current_step}${row.current_step.includes(" of ") ? "" : progress}`
        : status === "cancelled" ? (row.reason ?? "Cancelled.")
          : status === "input_required" ? "Waiting for you to confirm the report's size."
            : row.status === "awaiting_approval" ? "Report built; it waits for an admin's approval before it is published."
              : `Report ${row.status}.`,
    createdAt: row.created_at,
    lastUpdatedAt: row.updated_at,
    // Report rows are kept; the server doesn't expire tasks.
    ttlMs: null,
    pollIntervalMs: POLL_INTERVAL_MS,
  };
  if (status === "input_required" && row.input_key) return { ...task, inputRequests: { [row.input_key]: sizeQuestion(row) } };
  if (status === "completed") return { ...task, result: finalResult(row) };
  return task;
}

/** The task handle generate_sales_report returns in place of a tool result. */
export function taskHandle(reportId: string, createdAt: string) {
  return {
    resultType: "task",
    taskId: reportId,
    status: "working",
    statusMessage: "The report is being built.",
    createdAt,
    lastUpdatedAt: createdAt,
    ttlMs: null,
    pollIntervalMs: POLL_INTERVAL_MS,
  };
}

/** The caller's company's report for a task ID, or -32602 (unknown, or another company's). */
async function ownTask(db: TenantDatabase, ctx: TenantContext, taskId: string): Promise<ReportRow> {
  const parsed = reportIdSchema.safeParse(taskId);
  const row = parsed.success ? await findReport(db, ctx.orgId, taskId) : null;
  if (row === null) throw new ProtocolError(INVALID_PARAMS, "Failed to retrieve task: Task not found");
  return row;
}

const answerSchema = z.object({
  action: z.enum(["accept", "decline", "cancel"]),
  content: z.object({ build: z.boolean().optional() }).passthrough().optional(),
});

export function registerTaskMethods(server: McpServer, db: TenantDatabase, ctx: TenantContext): void {
  const low = server.server;
  low.registerCapabilities({ extensions: { [TASKS_EXTENSION_ID]: {} } });

  low.setRequestHandler("tasks/get", { params: z.object({ taskId: z.string().max(100) }).passthrough() }, async (params, request) => {
    requireTasks(request);
    const row = await ownTask(db, ctx, params.taskId);
    return { resultType: "complete", ...taskOf(row) };
  });

  low.setRequestHandler(
    "tasks/update",
    // The SDK lifts inputResponses out of params into mcpReq.inputResponses
    // (its multi-round-trip handling), so it is optional here.
    { params: z.object({ taskId: z.string().max(100), inputResponses: z.record(z.string(), z.unknown()).optional() }).passthrough() },
    async (params, request) => {
      requireTasks(request);
      const row = await ownTask(db, ctx, params.taskId);
      const responses = request.mcpReq.inputResponses ?? params.inputResponses ?? {};
      // Only the size question, only while it is outstanding; anything else is ignored (spec).
      const answer = row.status === "awaiting_input" && row.input_key ? responses[row.input_key] : undefined;
      if (answer === undefined) return { resultType: "complete" };
      // The answer must come from the person who started the report (the
      // company is already the token's; membership was re-checked for this
      // request, and the Workflow checks both again before it continues).
      if (row.started_by !== ctx.userId) {
        throw new ProtocolError(INVALID_PARAMS, "Only the person who started this report can answer its question.");
      }
      const parsed = answerSchema.safeParse(answer);
      const accepted = parsed.success && parsed.data.action === "accept" && parsed.data.content?.build === true;
      await answerSizeQuestion(db, ctx, row.report_id, accepted);
      return { resultType: "complete" };
    },
  );

  low.setRequestHandler("tasks/cancel", { params: z.object({ taskId: z.string().max(100) }).passthrough() }, async (params, request) => {
    requireTasks(request);
    const row = await ownTask(db, ctx, params.taskId);
    if (row.started_by !== ctx.userId && ctx.role !== "admin") {
      throw new ProtocolError(INVALID_PARAMS, "Only the person who started this report, or an admin, can cancel it.");
    }
    // Only work still in progress can be cancelled; a built report has completed.
    if (row.status === "running" || row.status === "awaiting_input") {
      try {
        await inSpan("workflow terminate", { "workflow.name": "sales-report", "workflow.instance": row.report_id }, async () =>
          (await env.SALES_REPORT.get(row.report_id)).terminate(),
        );
      } catch {
        // Already finished or gone: the row update below still records the intent.
      }
      await db.run(
        (query) =>
          query(
            `UPDATE sales_reports SET status = 'cancelled', current_step = 'cancelled', input_key = NULL,
                    reason = $3, updated_at = now()
             WHERE org_id = $1 AND report_id = $2 AND status IN ('running', 'awaiting_input')`,
            [ctx.orgId, row.report_id, "Cancelled at the user's request (tasks/cancel)."],
          ),
        { readOnly: false },
      );
    }
    return { resultType: "complete" };
  });
}
