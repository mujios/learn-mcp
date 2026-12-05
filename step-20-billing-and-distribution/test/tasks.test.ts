/**
 * The MCP Tasks extension over the sales-report Workflow: task handles,
 * tasks/get, the size question (input_required -> tasks/update), tasks/cancel
 * terminating the Workflow run, other companies' task IDs, and the fallback
 * for clients without Tasks.
 */
import { env } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { SIZE_EVENT } from "../src/reports/workflow";
import { type JsonRpcResponse, callMcp, callMcpWith, mcpAs } from "./mcp-client";
import { type ConnectedUser, companyAdmin, connectUser, reconnect } from "./oauth";
import { asOwner, deleteCompanies, seedCompany, setPlan } from "./sales-data";

// Workflows against Neon from this machine take a while: give each test room.
vi.setConfig({ testTimeout: 300_000 });

const TASKS = { extensions: { "io.modelcontextprotocol/tasks": {} } };
type Result = Record<string, unknown> & { taskId?: string; status?: string; resultType?: string; statusMessage?: string };
const result = (r: JsonRpcResponse) => (r.result ?? {}) as Result;
const text = (r: JsonRpcResponse) => r.result?.content?.[0]?.text ?? "";

const asTasks = (user: ConnectedUser) => ({
  generate: (args: Record<string, unknown>) => callMcpWith("tools/call", { name: "generate_sales_report", arguments: args }, user.token, TASKS),
  get: (taskId: string) => callMcpWith("tasks/get", { taskId }, user.token, TASKS),
  update: (taskId: string, inputResponses: Record<string, unknown>) =>
    callMcpWith("tasks/update", { taskId, inputResponses }, user.token, TASKS),
  cancel: (taskId: string) => callMcpWith("tasks/cancel", { taskId }, user.token, TASKS),
});

/** Polls tasks/get until the task reaches one of the wanted statuses. */
async function until(user: ConnectedUser, taskId: string, wanted: string[], tries = 120): Promise<Result> {
  let task: Result = {};
  for (let i = 0; i < tries; i++) {
    task = result(await asTasks(user).get(taskId));
    if (wanted.includes(String(task.status))) return task;
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`task ${taskId} stayed ${task.status}`);
}

let admin: ConnectedUser;
let member: ConnectedUser; // in admin's company
let other: ConnectedUser; // another company

beforeAll(async () => {
  [admin, other] = await Promise.all([connectUser("Tasks Admin"), connectUser("Tasks Other")]);
  const person = await connectUser("Tasks Member");
  await companyAdmin.addMember(admin.orgId, person.userId, "member");
  member = await reconnect(person, admin.orgId);
  await seedCompany(admin.orgId);
  // Many multi-year reports: more heavy jobs than Free allows (step 20). Billing is tested in billing.test.ts.
  await setPlan(admin.orgId, "business");
});
afterAll(async () => {
  await deleteCompanies([admin.orgId, other.orgId, member.orgId]);
});

describe("negotiation", () => {
  it("the server declares the Tasks extension", async () => {
    const discover = (await callMcp("server/discover", {}, admin.token)) as JsonRpcResponse & {
      result?: { capabilities?: { extensions?: Record<string, unknown> } };
    };

    expect(discover.result?.capabilities?.extensions).toHaveProperty(["io.modelcontextprotocol/tasks"]);
  });

  it("a client without Tasks gets an ordinary result and can't call tasks/* (-32021)", async () => {
    const plain = await mcpAs(admin.token).tool("generate_sales_report", { from_year: 2026 });
    const reportId = plain.result?.structuredContent?.report_id as string;
    const get = await callMcp("tasks/get", { taskId: reportId }, admin.token);

    expect(plain.result?.isError).not.toBe(true);
    expect(text(plain)).toContain("get_report_status");
    expect((plain.result as Result | undefined)?.resultType).not.toBe("task");
    expect(get.error?.code).toBe(-32021);
    await asTasks(admin).cancel(reportId);
  });
});

describe("a one-year report as a task", () => {
  it("returns a task handle at once, reports progress, and completes with the report as its result", { timeout: 600_000 }, async () => {
    const created = result(await asTasks(admin).generate({ from_year: 2026 }));
    expect(created).toMatchObject({ resultType: "task", status: "working", ttlMs: null, pollIntervalMs: 3000 });
    expect(created.taskId).toMatch(/^rpt_[a-f0-9]{32}$/);

    // Durable at once: tasks/get resolves straight away.
    const first = result(await asTasks(admin).get(created.taskId!));
    expect(first).toMatchObject({ resultType: "complete", taskId: created.taskId });
    expect(["working", "completed"]).toContain(first.status);

    const done = await until(admin, created.taskId!, ["completed", "cancelled"]);
    expect(done.status).toBe("completed");
    const final = done.result as { isError: boolean; structuredContent: { status: string; summary: { months: unknown[] } } };
    expect(final.isError).toBe(false);
    expect(final.structuredContent.status).toBe("awaiting_approval");
    expect(final.structuredContent.summary.months).toHaveLength(12);
    expect(done.statusMessage).toContain("admin's approval");
  });
});

describe("the size question: input_required, then tasks/update", () => {
  it("a two-year report asks first; declining cancels it", async () => {
    const { taskId } = result(await asTasks(admin).generate({ from_year: 2025, to_year: 2026 }));
    const asking = await until(admin, taskId!, ["input_required"]);
    const key = `confirm-size-${taskId}`;
    const request = (asking.inputRequests as Record<string, { method: string; params: { message: string } }>)[key];

    expect(request?.method).toBe("elicitation/create");
    expect(request?.params.message).toContain("2 years");
    const ack = await asTasks(admin).update(taskId!, { [key]: { action: "decline" } });
    expect(result(ack).resultType).toBe("complete");
    const cancelled = await until(admin, taskId!, ["cancelled"]);
    expect(cancelled.statusMessage).toContain("chose not to build it");
  });

  it("only the person who started it can answer; their 'yes' lets it carry on", async () => {
    const { taskId } = result(await asTasks(member).generate({ from_year: 2025, to_year: 2026 }));
    await until(member, taskId!, ["input_required"]);
    const key = `confirm-size-${taskId}`;
    const byAdmin = await asTasks(admin).update(taskId!, { [key]: { action: "accept", content: { build: true } } });
    expect(byAdmin.error?.code).toBe(-32602);
    expect(byAdmin.error?.message).toContain("Only the person who started");

    await asTasks(member).update(taskId!, { [key]: { action: "accept", content: { build: true } } });
    const working = await until(member, taskId!, ["working", "completed"]);
    expect(working.status).not.toBe("input_required");
    await asTasks(member).cancel(taskId!); // don't read 24 months in a test
  });

  it("a starter removed while it waited: the Workflow cancels it with the reason", async () => {
    const leaver = await connectUser("Tasks Leaver");
    await companyAdmin.addMember(admin.orgId, leaver.userId, "member");
    const leaverAtA = await reconnect(leaver, admin.orgId);
    const { taskId } = result(await asTasks(leaverAtA).generate({ from_year: 2025, to_year: 2026 }));
    await until(leaverAtA, taskId!, ["input_required"]);
    await companyAdmin.remove(admin.orgId, leaver.userId);
    // Their own tasks/update is refused outright now (not a member: 403)...
    const refused = await asTasks(leaverAtA).update(taskId!, { [`confirm-size-${taskId}`]: { action: "accept", content: { build: true } } });
    expect(refused.error).toBeDefined();
    // ...and an answer that reached the Workflow anyway is checked again there.
    await (await env.SALES_REPORT.get(taskId!)).sendEvent({ type: SIZE_EVENT, payload: { accepted: true, userId: leaver.userId, requestId: "t" } });
    const cancelled = await until(admin, taskId!, ["cancelled"]);
    expect(cancelled.statusMessage).toContain("removed from the company while it waited");
    await deleteCompanies([leaver.orgId]);
  });

  it("the fallback tool answers the same question for clients without Tasks", async () => {
    const plain = await mcpAs(admin.token).tool("generate_sales_report", { from_year: 2025, to_year: 2026 });
    const reportId = plain.result?.structuredContent?.report_id as string;
    await until(admin, reportId, ["input_required"]);
    const byMember = await mcpAs(member.token).tool("confirm_report_size", { report_id: reportId, build: true });
    const declined = await mcpAs(admin.token).tool("confirm_report_size", { report_id: reportId, build: false });

    expect(text(byMember)).toContain("Only the person who started");
    expect(text(declined)).toContain("cancelled");
    await until(admin, reportId, ["cancelled"]);
  });

  it("refuses ranges over three years before starting anything", async () => {
    const tooLong = await mcpAs(admin.token).tool("generate_sales_report", { from_year: 2023, to_year: 2026 });

    expect(text(tooLong)).toContain("at most 3 years");
  });
});

describe("cancelling and ownership", () => {
  it("tasks/cancel terminates the Workflow run and the task reads cancelled", async () => {
    const { taskId } = result(await asTasks(admin).generate({ from_year: 2025, to_year: 2026 }));
    await until(admin, taskId!, ["input_required"]);
    const ack = await asTasks(admin).cancel(taskId!);
    const instance = await (await env.SALES_REPORT.get(taskId!)).status();
    const task = result(await asTasks(admin).get(taskId!));

    expect(result(ack).resultType).toBe("complete");
    expect(instance.status).toBe("terminated");
    expect(task).toMatchObject({ status: "cancelled", statusMessage: expect.stringContaining("tasks/cancel") });
  });

  it("another company's task ID is 'not found' for tasks/get, tasks/update and tasks/cancel, and nothing changes", async () => {
    const { taskId } = result(await asTasks(admin).generate({ from_year: 2025, to_year: 2026 }));
    await until(admin, taskId!, ["input_required"]);
    const [get, update, cancel, missing] = await Promise.all([
      asTasks(other).get(taskId!),
      asTasks(other).update(taskId!, { [`confirm-size-${taskId}`]: { action: "accept", content: { build: true } } }),
      asTasks(other).cancel(taskId!),
      asTasks(other).get(`rpt_${"0".repeat(32)}`),
    ]);

    for (const response of [get, update, cancel]) {
      expect(response.error).toEqual(expect.objectContaining({ code: -32602, message: "Failed to retrieve task: Task not found" }));
    }
    expect(missing.error?.message).toBe(get.error?.message); // indistinguishable from a task that doesn't exist
    expect(result(await asTasks(admin).get(taskId!)).status).toBe("input_required");
    await asTasks(admin).cancel(taskId!);
  });

  it("a member can't cancel someone else's task; an admin can", async () => {
    const { taskId } = result(await asTasks(admin).generate({ from_year: 2025, to_year: 2026 }));
    await until(admin, taskId!, ["input_required"]);
    const byMember = await asTasks(member).cancel(taskId!);

    expect(byMember.error?.message).toContain("Only the person who started");
    expect(result(await asTasks(admin).get(taskId!)).status).toBe("input_required");
    await asTasks(admin).cancel(taskId!);
    const [row] = await asOwner((q) => q<{ status: string }>("SELECT status FROM sales_reports WHERE org_id = $1 AND report_id = $2", [admin.orgId, taskId]));
    expect(row?.status).toBe("cancelled");
  });
});
