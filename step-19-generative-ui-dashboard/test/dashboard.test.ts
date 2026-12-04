/**
 * Step 19: the intent-driven dashboard. The pure parts (periods, forecast),
 * then show_dashboard over MCP: the panels the model asked for, filled with
 * the caller's own data and nobody else's, in the order asked.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import dashboardEvals from "../evals/dashboard.json";
import { forecastRevenue } from "../src/dashboard/forecast";
import { PANEL_NAMES } from "../src/dashboard/panels";
import { PERIOD_PRESETS } from "../src/dashboard/period";
import { customPeriod, presetPeriod } from "../src/dashboard/period";
import type { Dashboard, Panel } from "../src/dashboard/types";
import { type JsonRpcResponse, mcpAs } from "./mcp-client";
import { type ConnectedUser, companyAdmin, connectUser, reconnect } from "./oauth";
import { deleteCompanies, ownerQuery, seedCompany } from "./sales-data";

const day = (iso: string) => new Date(`${iso}T12:00:00Z`);
const dashboardOf = (r: JsonRpcResponse) => r.result?.structuredContent as unknown as Dashboard;
const panel = <K extends Panel["kind"]>(d: Dashboard, id: string, kind: K) => {
  const found = d.panels.find((p) => p.id === id);
  if (found?.kind !== kind) throw new Error(`no ${kind} panel ${id}`);
  return found as Extract<Panel, { kind: K }>;
};
const text = (r: JsonRpcResponse) => r.result?.content?.[0]?.text ?? r.error?.message ?? "";
const daysIn = (p: { from: string; to: string }) => (Date.parse(p.to) - Date.parse(p.from)) / 86_400_000 + 1;

describe("periods (pure)", () => {
  const today = day("2026-12-04");

  it("works out last quarter, this quarter and last month from today", () => {
    expect(presetPeriod("last_quarter", today)).toMatchObject({ from: "2026-07-01", to: "2026-09-30", label: "Q3 2026" });
    expect(presetPeriod("this_quarter", today)).toMatchObject({ from: "2026-10-01", to: "2026-12-04" });
    expect(presetPeriod("last_month", today)).toMatchObject({ from: "2026-11-01", to: "2026-11-30", label: "Nov 2026" });
    expect(presetPeriod("last_year", today)).toMatchObject({ from: "2025-01-01", to: "2025-12-31" });
  });

  it("crosses the year boundary in January", () => {
    const january = day("2026-01-15");
    expect(presetPeriod("last_month", january)).toMatchObject({ from: "2025-12-01", to: "2025-12-31" });
    expect(presetPeriod("last_quarter", january)).toMatchObject({ from: "2025-10-01", to: "2025-12-31", label: "Q4 2025" });
    expect(presetPeriod("last_12_months", january).from).toBe("2025-02-01");
  });

  it("compares with the same number of days just before", () => {
    for (const preset of ["last_quarter", "this_month", "last_90_days", "last_year"] as const) {
      const p = presetPeriod(preset, today);
      expect(daysIn(p.previous), preset).toBe(daysIn(p));
      expect(Date.parse(p.previous.to) + 86_400_000, preset).toBe(Date.parse(p.from));
    }
  });

  it("refuses an exact period that ends before it starts, or is over three years", () => {
    expect(customPeriod("2026-05-01", "2026-04-01")).toHaveProperty("error");
    expect(customPeriod("2020-01-01", "2026-01-01")).toHaveProperty("error");
  });
});

describe("forecast (pure)", () => {
  it("carries a straight line forward", () => {
    const f = forecastRevenue(
      [
        { month: "2026-01", revenue: 100 },
        { month: "2026-02", revenue: 200 },
        { month: "2026-03", revenue: 300 },
      ],
      "2026-06",
    );
    expect(f).toEqual({
      ok: true,
      history: expect.any(Array),
      projected: [
        { month: "2026-04", revenue: 400 },
        { month: "2026-05", revenue: 500 },
        { month: "2026-06", revenue: 600 },
      ],
      monthlyChange: 100,
    });
  });

  it("leaves out the month in progress, and refuses with under three complete months", () => {
    const f = forecastRevenue(
      [
        { month: "2026-10", revenue: 100 },
        { month: "2026-11", revenue: 100 },
        { month: "2026-12", revenue: 5 },
      ],
      "2026-12",
    );
    expect(f.ok).toBe(false);
  });

  it("never projects below zero, and crosses a year boundary", () => {
    const f = forecastRevenue(
      [
        { month: "2026-10", revenue: 300 },
        { month: "2026-11", revenue: 150 },
        { month: "2026-12", revenue: 10 },
      ],
      "2027-02",
    );
    if (!f.ok) throw new Error("expected a forecast");
    expect(f.projected.map((p) => p.month)).toEqual(["2027-01", "2027-02", "2027-03"]);
    expect(f.projected.every((p) => p.revenue >= 0)).toBe(true);
  });
});

describe("the dashboard eval set (evals/dashboard.json)", () => {
  it("has 20 prompts that only name real panels and periods", () => {
    const prompts = dashboardEvals.prompts as { id: string; args?: { panels?: string[]; period?: string } }[];
    expect(prompts).toHaveLength(20);
    expect(new Set(prompts.map((p) => p.id)).size).toBe(20);
    for (const p of prompts) {
      for (const name of p.args?.panels ?? []) expect(PANEL_NAMES as readonly string[], p.id).toContain(name);
      if (p.args?.period) expect(PERIOD_PRESETS as readonly string[], p.id).toContain(p.args.period);
    }
  });
});

describe("show_dashboard over MCP", () => {
  let a: ConnectedUser; // company A admin, with sales
  let colleague: ConnectedUser; // a member of company A
  let b: ConnectedUser; // company B, no sales

  beforeAll(async () => {
    [a, colleague, b] = await Promise.all([connectUser("Dash A"), connectUser("Dash Colleague"), connectUser("Dash B")]);
    await seedCompany(a.orgId);
    await companyAdmin.addMember(a.orgId, colleague.userId, "member");
    colleague = await reconnect(colleague, a.orgId);
  });

  afterAll(async () => {
    await deleteCompanies([a.orgId, b.orgId, colleague.orgId]);
  });

  const YEAR = { from: "2025-12-01", to: "2026-11-30" };

  it("fills the panels the model asked for, in its order, with the company's real totals", async () => {
    const response = await mcpAs(a.token).tool("show_dashboard", { panels: ["revenue_trend", "kpis"], ...YEAR, title: "Our year" });
    const d = dashboardOf(response);
    const [truth] = await ownerQuery(
      `SELECT round(sum(i.quantity * i.unit_price), 2)::float8 AS revenue, count(DISTINCT o.order_id)::int AS orders
       FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
       WHERE o.org_id = $1 AND o.order_date BETWEEN $2 AND $3`,
      [a.orgId, YEAR.from, YEAR.to],
    );

    expect(response.result?.isError).not.toBe(true);
    expect(d.title).toBe("Our year");
    expect(d.panels.map((p) => p.id)).toEqual(["revenue_trend", "kpis"]);
    const kpis = panel(d, "kpis", "kpis");
    expect(kpis.items.find((k) => k.label === "Revenue")?.value).toBeCloseTo(Number(truth?.revenue), 2);
    expect(kpis.items.find((k) => k.label === "Orders")?.value).toBe(Number(truth?.orders));
    const trend = panel(d, "revenue_trend", "bars");
    expect(trend.rows).toHaveLength(12);
    expect(trend.rows.reduce((s, r) => s + r.value, 0)).toBeCloseTo(Number(truth?.revenue), 1);
    // Hosts without screens get the same numbers as text.
    expect(text(response)).toContain("Key numbers: Revenue");
  });

  it("forecasts three months ahead, marked as projected, with an honest note", async () => {
    const d = dashboardOf(await mcpAs(a.token).tool("show_dashboard", { panels: ["forecast"], ...YEAR }));
    const forecast = panel(d, "forecast", "bars");
    const projected = forecast.rows.filter((r) => r.projected);

    expect(projected.map((r) => r.label)).toEqual(["2026-12", "2027-01", "2027-02"]);
    expect(forecast.rows.filter((r) => !r.projected)).toHaveLength(12);
    expect(forecast.note).toMatch(/not a promise/);
  });

  it("builds charts and tables from the named questions", async () => {
    const d = dashboardOf(
      await mcpAs(a.token).tool("show_dashboard", { panels: ["top_products", "slow_movers", "recent_orders", "reports"], ...YEAR, limit: 3 }),
    );
    expect(panel(d, "top_products", "bars").rows).toHaveLength(3);
    expect(panel(d, "slow_movers", "table").rows).toHaveLength(3);
    expect(panel(d, "recent_orders", "table").columns.map((c) => c.key)).toEqual(["order_ref", "order_date", "customer", "total"]);
    expect(panel(d, "reports", "reports").reports).toEqual([]);
  });

  it("shows the user's own draft from their Durable Object", async () => {
    await mcpAs(a.token).tool("add_to_draft", { customer_email: "orders@lahoremart.pk", lines: [{ product: "Green Tea 100g", quantity: 3 }] });
    const mine = panel(dashboardOf(await mcpAs(a.token).tool("show_dashboard", { panels: ["my_draft"] })), "my_draft", "draft");
    const theirs = panel(dashboardOf(await mcpAs(colleague.token).tool("show_dashboard", { panels: ["my_draft"] })), "my_draft", "draft");

    expect(mine.draft?.lines).toEqual([expect.objectContaining({ product: "Green Tea 100g", quantity: 3 })]);
    // Same company, different person: a draft is personal.
    expect(theirs.draft).toBeNull();
  });

  it("isolation: company B sees zeros and empty panels, never A's numbers", async () => {
    const all = ["kpis", "revenue_trend", "top_products", "top_customers", "largest_orders", "recent_orders", "my_draft"] as const;
    const [aDash, bDash] = await Promise.all(
      [a, b].map(async (user) => dashboardOf(await mcpAs(user.token).tool("show_dashboard", { panels: all.slice(0, 6), ...YEAR }))),
    );
    const bDraft = dashboardOf(await mcpAs(b.token).tool("show_dashboard", { panels: ["my_draft", "my_imports", "reports"] }));

    expect(panel(aDash!, "kpis", "kpis").items[0]?.value).toBeGreaterThan(0);
    expect(panel(bDash!, "kpis", "kpis").items.every((k) => k.value === 0)).toBe(true);
    for (const id of ["revenue_trend", "top_products", "top_customers"]) expect(panel(bDash!, id, "bars").rows).toEqual([]);
    for (const id of ["largest_orders", "recent_orders"]) expect(panel(bDash!, id, "table").rows).toEqual([]);
    expect(panel(bDraft, "my_draft", "draft").draft).toBeNull();
    expect(panel(bDraft, "my_imports", "imports").imports).toEqual([]);
    expect(panel(bDraft, "reports", "reports").reports).toEqual([]);
    expect(JSON.stringify(bDash)).not.toContain("Lahore Mart");
  });

  it("a colleague sees the company's numbers, which belong to the company, not the person", async () => {
    const mine = dashboardOf(await mcpAs(a.token).tool("show_dashboard", { panels: ["kpis"], ...YEAR }));
    const theirs = dashboardOf(await mcpAs(colleague.token).tool("show_dashboard", { panels: ["kpis"], ...YEAR }));
    expect(panel(theirs, "kpis", "kpis").items).toEqual(panel(mine, "kpis", "kpis").items);
  });

  it("refuses bad requests before reading anything", async () => {
    const tooMany = await mcpAs(a.token).tool("show_dashboard", {
      panels: ["kpis", "forecast", "top_products", "top_customers", "slow_movers", "reports", "my_draft"],
    });
    const unknown = await mcpAs(a.token).tool("show_dashboard", { panels: ["everything"] });
    const halfDates = await mcpAs(a.token).tool("show_dashboard", { panels: ["kpis"], from: "2026-01-01" });
    const backwards = await mcpAs(a.token).tool("show_dashboard", { panels: ["kpis"], from: "2026-05-01", to: "2026-04-01" });
    const companyId = await mcpAs(a.token).tool("show_dashboard", { panels: ["kpis"], org_id: b.orgId });

    for (const r of [tooMany, unknown, halfDates, backwards]) expect(r.result?.isError === true || r.error !== undefined).toBe(true);
    expect(text(backwards)).toMatch(/before it starts/);
    // There is no company argument: an extra one is either refused or ignored, and
    // either way the answer is about A's company only.
    expect(JSON.stringify(companyId)).not.toContain(b.orgId);
    if (companyId.result?.isError !== true && companyId.error === undefined) {
      expect(panel(dashboardOf(companyId), "kpis", "kpis").items[0]?.value).toBeGreaterThan(0);
    }
  });

  it("works on a read-only connection (stockroom:read)", async () => {
    const reader = await reconnect(a, a.orgId, "openid profile email stockroom:read");
    const r = await mcpAs(reader.token).tool("show_dashboard", { panels: ["kpis"] });
    expect(r.result?.isError).not.toBe(true);
  });
});
