/**
 * Year-end sales reports on Cloudflare Workflows: one real run end to end
 * through the tools, then single instances driven with the Workflow test
 * introspector (mocked month pages so they run fast): approval re-checked at
 * publish time, a failed step, an approval that never comes, and runs that
 * belong to someone else.
 */
import { env, introspectWorkflowInstance } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type MonthPage, type ReportParams, summarize } from "../src/reports/workflow";
import { type JsonRpcResponse, mcpAs } from "./mcp-client";
import { type ConnectedUser, companyAdmin, connectUser, reconnect } from "./oauth";
import { asOwner, deleteCompanies, seedCompany } from "./sales-data";

const content = (r: JsonRpcResponse) => r.result?.structuredContent ?? {};
const text = (r: JsonRpcResponse) => r.result?.content?.[0]?.text ?? "";
const YEAR = 2026;
const months = Array.from({ length: 12 }, (_, i) => `${YEAR}-${String(i + 1).padStart(2, "0")}`);

const page = (month: string, revenue: number): MonthPage => ({
  month,
  orders: 2,
  revenue,
  products: [{ name: "Basmati Rice 5kg", revenue, orders: 2, units: 4 }],
  customers: [{ name: "Lahore Mart", revenue, orders: 2, units: 4 }],
});

const statusOf = async (orgId: string, reportId: string) =>
  (await asOwner((q) => q<{ status: string; reason: string | null; current_step: string }>(
    "SELECT status, reason, current_step FROM sales_reports WHERE org_id = $1 AND report_id = $2", [orgId, reportId],
  )))[0];

/** Waits until the report's own row reaches a status (the table is the source of truth). */
async function untilStatus(orgId: string, reportId: string, wanted: string) {
  for (let i = 0; i < 40; i++) {
    if ((await statusOf(orgId, reportId))?.status === wanted) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`report ${reportId} never reached ${wanted}`);
}

/**
 * Starts a run directly (as start_sales_report does: the row first, then the
 * instance) with every month mocked, plus any extra test modifications.
 */
async function startMocked(
  user: { orgId: string; userId: string },
  extra: (m: Parameters<Parameters<Awaited<ReturnType<typeof introspectWorkflowInstance>>["modify"]>[0]>[0]) => Promise<void> = async () => {},
  mockMonths = true,
) {
  const reportId = `rpt_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;
  await asOwner((q) => q("INSERT INTO sales_reports (org_id, report_id, started_by, year, to_year) VALUES ($1, $2, $3, $4, $4)", [user.orgId, reportId, user.userId, YEAR]));
  const instance = await introspectWorkflowInstance(env.SALES_REPORT, reportId);
  await instance.modify(async (m) => {
    await m.disableRetryDelays();
    if (mockMonths) for (const [i, month] of months.entries()) await m.mockStepResult({ name: `read ${month}` }, page(month, 1000 * (i + 1)));
    await extra(m);
  });
  const params: ReportParams = { envelope: { orgId: user.orgId, userId: user.userId, requestId: "test" }, reportId, year: YEAR };
  await env.SALES_REPORT.create({ id: reportId, params });
  return { reportId, instance };
}

describe("the summary", () => {
  it("adds up the year and ranks products and customers by revenue", () => {
    const summary = summarize(YEAR, [
      { month: "2026-01", orders: 2, revenue: 300, products: [{ name: "Rice", revenue: 200, orders: 2, units: 4 }, { name: "Tea", revenue: 100, orders: 1, units: 9 }], customers: [{ name: "A", revenue: 300, orders: 2, units: 13 }] },
      { month: "2026-02", orders: 1, revenue: 150, products: [{ name: "Tea", revenue: 150, orders: 1, units: 10 }], customers: [{ name: "B", revenue: 150, orders: 1, units: 10 }] },
    ]);

    expect(summary).toMatchObject({ year: YEAR, orders: 3, revenue: 450 });
    expect(summary.top_products.map((p) => [p.name, p.revenue, p.units])).toEqual([["Tea", 250, 19], ["Rice", 200, 4]]);
    expect(summary.months).toEqual([{ month: "2026-01", orders: 2, revenue: 300 }, { month: "2026-02", orders: 1, revenue: 150 }]);
  });
});

describe("a report from start to publish, through the tools (real month reads)", () => {
  let admin: ConnectedUser;

  beforeAll(async () => {
    admin = await connectUser("Report Admin");
    await seedCompany(admin.orgId);
  });
  afterAll(async () => {
    await deleteCompanies([admin.orgId]);
  });

  it("starts at once, builds the year step by step, waits for approval, then publishes", { timeout: 600_000 }, async () => {
    const started = await mcpAs(admin.token).tool("start_sales_report", { year: YEAR });
    const reportId = content(started).report_id as string;
    expect(text(started)).toContain("runs in the background");

    let status: Record<string, unknown> = {};
    for (let i = 0; i < 120 && status.status !== "awaiting_approval"; i++) {
      await new Promise((r) => setTimeout(r, 3000));
      status = content(await mcpAs(admin.token).tool("get_report_status", { report_id: reportId }));
    }
    expect(status).toMatchObject({ status: "awaiting_approval", current_step: "waiting for approval" });
    // Deployed, a paused instance reports "waiting"; the local engine reports "running".
    expect(["waiting", "running"]).toContain(status.workflow_status);
    const summary = status.summary as { orders: number; months: unknown[]; top_customers: { name: string }[] };
    expect(summary.orders).toBeGreaterThan(0);
    expect(summary.months).toHaveLength(12);
    expect(summary.top_customers[0]?.name).toBeTruthy();

    const approved = await mcpAs(admin.token).tool("approve_report", { report_id: reportId });
    expect(approved.result?.isError).not.toBe(true);
    for (let i = 0; i < 40 && status.status !== "published"; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      status = content(await mcpAs(admin.token).tool("get_report_status", { report_id: reportId }));
    }
    expect(status).toMatchObject({ status: "published", current_step: "published" });
  });
});

describe("single runs, driven by the test introspector", () => {
  let admin: ConnectedUser;
  let member: ConnectedUser;
  let other: ConnectedUser; // another company

  beforeAll(async () => {
    [admin, other] = await Promise.all([connectUser("Flow Admin"), connectUser("Flow Other")]);
    const person = await connectUser("Flow Member");
    await companyAdmin.addMember(admin.orgId, person.userId, "member");
    member = await reconnect(person, admin.orgId);
  });
  afterAll(async () => {
    await deleteCompanies([admin.orgId, other.orgId, member.orgId]);
  });

  it("publishes when an admin approves (and the approver is still an admin at publish time)", async () => {
    const { reportId, instance } = await startMocked(admin, (m) =>
      m.mockEvent({ type: "approval", payload: { approverId: admin.userId, requestId: "t" } }),
    );
    try {
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toEqual({ status: "published" });
      expect(await statusOf(admin.orgId, reportId)).toMatchObject({ status: "published" });
    } finally {
      await instance.dispose();
    }
  });

  it("refuses to publish if the approval comes from someone who isn't (or is no longer) an admin", async () => {
    const { reportId, instance } = await startMocked(admin, (m) =>
      m.mockEvent({ type: "approval", payload: { approverId: member.userId, requestId: "t" } }),
    );
    try {
      await instance.waitForStatus("complete");
      expect(await statusOf(admin.orgId, reportId)).toMatchObject({
        status: "refused",
        reason: "Not published: the approver is no longer an admin of the company.",
      });
    } finally {
      await instance.dispose();
    }
  });

  it("refuses to publish if the starter has left the company", async () => {
    const leaver = await connectUser("Flow Leaver");
    await companyAdmin.addMember(admin.orgId, leaver.userId, "member");
    const { reportId, instance } = await startMocked({ orgId: admin.orgId, userId: leaver.userId }, (m) =>
      m.mockEvent({ type: "approval", payload: { approverId: admin.userId, requestId: "t" } }),
    );
    await companyAdmin.remove(admin.orgId, leaver.userId);
    try {
      await instance.waitForStatus("complete");
      expect((await statusOf(admin.orgId, reportId))?.reason).toContain("no longer a member");
    } finally {
      await instance.dispose();
      await deleteCompanies([leaver.orgId]);
    }
  });

  it("a step that keeps failing is retried, then the report is marked failed (not left running)", async () => {
    const { reportId, instance } = await startMocked(admin, (m) =>
      m.mockStepError({ name: `read ${YEAR}-03` }, new Error("database unreachable")),
      false,
    );
    try {
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toEqual({ status: "failed" });
      expect(await statusOf(admin.orgId, reportId)).toMatchObject({ status: "failed", reason: expect.stringContaining("database unreachable") });
    } finally {
      await instance.dispose();
    }
  });

  it("an approval that never comes expires the report", async () => {
    const { reportId, instance } = await startMocked(admin, (m) => m.forceEventTimeout({ name: "wait for approval" }));
    try {
      await instance.waitForStatus("complete");
      expect(await statusOf(admin.orgId, reportId)).toMatchObject({ status: "expired" });
    } finally {
      await instance.dispose();
    }
  });

  it("a run whose envelope names a user who didn't start it touches nothing", async () => {
    const reportId = `rpt_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;
    await asOwner((q) => q("INSERT INTO sales_reports (org_id, report_id, started_by, year, to_year) VALUES ($1, $2, $3, $4, $4)", [admin.orgId, reportId, admin.userId, YEAR]));
    const instance = await introspectWorkflowInstance(env.SALES_REPORT, reportId);
    // Company A's report, but the envelope claims company B's admin.
    await env.SALES_REPORT.create({ id: reportId, params: { envelope: { orgId: other.orgId, userId: other.userId, requestId: "t" }, reportId, year: YEAR } });
    try {
      await instance.waitForStatus("errored");
      expect(await statusOf(admin.orgId, reportId)).toMatchObject({ status: "running", current_step: "queued" });
    } finally {
      await instance.dispose();
    }
  });

  it("tools: another company's run is 'not found'; members can't approve; only waiting reports can be approved", { timeout: 180_000 }, async () => {
    const { reportId, instance } = await startMocked(admin);
    try {
      await untilStatus(admin.orgId, reportId, "awaiting_approval");
      const [otherStatus, otherApprove, memberApprove, ownStatus] = await Promise.all([
        mcpAs(other.token).tool("get_report_status", { report_id: reportId }),
        mcpAs(other.token).tool("approve_report", { report_id: reportId }),
        mcpAs(member.token).tool("approve_report", { report_id: reportId }),
        mcpAs(member.token).tool("get_report_status", { report_id: reportId }),
      ]);
      expect(text(otherStatus)).toContain(`No report ${reportId}`);
      expect(text(otherApprove)).toContain(`No report ${reportId}`);
      expect(text(memberApprove)).toContain("Forbidden (403)");
      // Anyone in the company may follow it.
      expect(content(ownStatus)).toMatchObject({ status: "awaiting_approval" });
      expect((content(ownStatus).summary as { revenue: number }).revenue).toBe(78_000);
    } finally {
      await instance.dispose();
    }
    // A report still being built can't be approved: the tool checks the company's table first.
    const running = `rpt_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;
    await asOwner((q) => q("INSERT INTO sales_reports (org_id, report_id, started_by, year, to_year) VALUES ($1, $2, $3, $4, $4)", [admin.orgId, running, admin.userId, YEAR]));
    const early = await mcpAs(admin.token).tool("approve_report", { report_id: running });
    expect(text(early)).toContain("not waiting for approval");
  });
});
