/**
 * The panel catalogue: every panel the model can put on a dashboard, and how
 * each is built. The model chooses panels by name (show_dashboard's
 * `panels`); it never writes SQL and never names a company.
 *
 * Every Neon read goes through the tenant router (db.run -> forTenant), so
 * row-level security limits it to the caller's company, and every statement
 * also filters on org_id. The draft comes from the caller's own Durable
 * Object, imports are the caller's own (as get_import_status), and reports
 * are the company's (as get_report_status).
 */
import type { Query } from "../db/postgres";
import { answerQuestion, type QuestionName, type Row } from "../sales/questions";
import { listOrders } from "../sales/orders";
import { forecastRevenue, type MonthValue } from "./forecast";
import type { Period } from "./period";
import type { BarRow, DraftPanelData, ImportItem, KpiItem, Panel, ReportItem, TableColumn } from "./types";

export const PANEL_NAMES = [
  "kpis",
  "revenue_trend",
  "forecast",
  "top_products",
  "top_customers",
  "revenue_by_city",
  "revenue_by_category",
  "slow_movers",
  "lapsed_customers",
  "largest_orders",
  "recent_orders",
  "my_draft",
  "my_imports",
  "reports",
] as const;
export type PanelName = (typeof PANEL_NAMES)[number];

/** One line per panel, for the tool's description: what it shows and when to pick it. */
export const PANEL_GUIDE: Record<PanelName, string> = {
  kpis: "revenue, orders, average order value and active customers for the period, each with its change on the period before. Start most overviews with it",
  revenue_trend: "revenue month by month (a chart)",
  forecast: "the next 3 months projected from the monthly trend (a chart). For 'forecast', 'next quarter', 'where are we heading'; give it a period of 6 to 12 months of history",
  top_products: "best-selling products by revenue (a chart)",
  top_customers: "best customers by revenue (a chart)",
  revenue_by_city: "revenue by customer city (a chart)",
  revenue_by_category: "revenue by product category (a chart)",
  slow_movers: "products selling least, including none (a table)",
  lapsed_customers: "customers with no order in the last 60 days of the period (a table)",
  largest_orders: "the biggest orders by value (a table)",
  recent_orders: "the latest orders (a table)",
  my_draft: "the user's own draft order, not yet placed",
  my_imports: "the user's own recent bulk imports and how they went",
  reports: "the company's year-end sales report runs and their status",
};

export type PanelContext = {
  orgId: string;
  userId: string;
  period: Period;
  /** For the forecast: the month in progress is left out. */
  currentMonth: string;
  limit: number;
};

/** The parts of the server a panel may read, passed in so the module stays testable. */
export type PanelSources = {
  query: Query;
  draft: () => Promise<DraftPanelData | null>;
};

const rows = (r: Row[]) => r;
const num = (value: unknown) => Number(value ?? 0);
const bars = (r: Row[], label: string, value = "revenue"): BarRow[] => r.map((x) => ({ label: String(x[label] ?? ""), value: num(x[value]) }));
const ask = (q: Query, ctx: PanelContext, question: QuestionName, from = ctx.period.from, to = ctx.period.to) =>
  answerQuestion(q, { orgId: ctx.orgId, question, from, to, limit: ctx.limit });

const change = (now: number, before: number): number | null => (before === 0 ? null : (now - before) / before);

async function totals(q: Query, orgId: string, from: string, to: string) {
  const [row] = await q<{ revenue: number; orders: number; customers: number }>(
    `SELECT coalesce(round(sum(i.quantity * i.unit_price), 2), 0)::float8 AS revenue,
            count(DISTINCT o.order_id)::int AS orders,
            count(DISTINCT o.customer_id)::int AS customers
     FROM orders AS o JOIN order_items AS i ON i.org_id = o.org_id AND i.order_id = o.order_id
     WHERE o.org_id = $1 AND o.order_date >= $2::date AND o.order_date <= $3::date`,
    [orgId, from, to],
  );
  return { revenue: num(row?.revenue), orders: num(row?.orders), customers: num(row?.customers) };
}

const TABLES: Partial<Record<PanelName, { question: QuestionName; columns: TableColumn[] }>> = {
  slow_movers: {
    question: "slow_movers",
    columns: [
      { key: "product", label: "Product", format: "text" },
      { key: "category", label: "Category", format: "text" },
      { key: "units", label: "Units", format: "count" },
      { key: "revenue", label: "Revenue", format: "money" },
    ],
  },
  lapsed_customers: {
    question: "lapsed_customers",
    columns: [
      { key: "customer", label: "Customer", format: "text" },
      { key: "city", label: "City", format: "text" },
      { key: "last_order", label: "Last order", format: "date" },
      { key: "days_since_last_order", label: "Days since", format: "count" },
    ],
  },
  largest_orders: {
    question: "largest_orders",
    columns: [
      { key: "order_ref", label: "Order", format: "text" },
      { key: "order_date", label: "Date", format: "date" },
      { key: "customer", label: "Customer", format: "text" },
      { key: "total", label: "Total", format: "money" },
    ],
  },
};

const CHARTS: Partial<Record<PanelName, { question: QuestionName; label: string }>> = {
  top_products: { question: "top_products", label: "product" },
  top_customers: { question: "best_customers", label: "customer" },
  revenue_by_city: { question: "revenue_by_city", label: "city" },
  revenue_by_category: { question: "revenue_by_category", label: "category" },
};

const TITLES: Record<PanelName, string> = {
  kpis: "Key numbers",
  revenue_trend: "Revenue by month",
  forecast: "Revenue forecast",
  top_products: "Top products",
  top_customers: "Top customers",
  revenue_by_city: "Revenue by city",
  revenue_by_category: "Revenue by category",
  slow_movers: "Slow movers",
  lapsed_customers: "Customers gone quiet",
  largest_orders: "Largest orders",
  recent_orders: "Recent orders",
  my_draft: "Your draft order",
  my_imports: "Your imports",
  reports: "Year-end reports",
};

/** Builds one panel. Throws only on a database error; empty data is an empty panel. */
export async function buildPanel(name: PanelName, ctx: PanelContext, src: PanelSources): Promise<Panel> {
  const q = src.query;
  const base = { id: name, title: TITLES[name] };

  if (name === "kpis") {
    const [now, before] = await Promise.all([
      totals(q, ctx.orgId, ctx.period.from, ctx.period.to),
      totals(q, ctx.orgId, ctx.period.previous.from, ctx.period.previous.to),
    ]);
    const aov = (t: typeof now) => (t.orders === 0 ? 0 : Math.round((t.revenue / t.orders) * 100) / 100);
    const items: KpiItem[] = [
      { label: "Revenue", value: now.revenue, format: "money", change: change(now.revenue, before.revenue) },
      { label: "Orders", value: now.orders, format: "count", change: change(now.orders, before.orders) },
      { label: "Average order", value: aov(now), format: "money", change: change(aov(now), aov(before)) },
      { label: "Customers ordering", value: now.customers, format: "count", change: change(now.customers, before.customers) },
    ];
    return { ...base, kind: "kpis", items, note: `Compared with ${ctx.period.previous.from} to ${ctx.period.previous.to}.` };
  }

  if (name === "revenue_trend") {
    return { ...base, kind: "bars", format: "money", rows: bars(await ask(q, ctx, "monthly_revenue"), "month") };
  }

  if (name === "forecast") {
    const history: MonthValue[] = (await ask(q, ctx, "monthly_revenue")).map((r) => ({ month: String(r.month), revenue: num(r.revenue) }));
    const forecast = forecastRevenue(history, ctx.currentMonth);
    if (!forecast.ok) return { ...base, kind: "bars", format: "money", rows: [], note: forecast.reason };
    const sign = forecast.monthlyChange >= 0 ? "up" : "down";
    return {
      ...base,
      kind: "bars",
      format: "money",
      rows: [
        ...forecast.history.map((h) => ({ label: h.month, value: h.revenue })),
        ...forecast.projected.map((p) => ({ label: p.month, value: p.revenue, projected: true })),
      ],
      note:
        `Projected months are a straight-line trend through ${forecast.history.length} complete months ` +
        `(about ${Math.abs(forecast.monthlyChange).toLocaleString("en")} ${sign} a month): a guide, not a promise.`,
    };
  }

  const chart = CHARTS[name];
  if (chart) return { ...base, kind: "bars", format: "money", rows: bars(await ask(q, ctx, chart.question), chart.label) };

  const table = TABLES[name];
  if (table) return { ...base, kind: "table", columns: table.columns, rows: rows(await ask(q, ctx, table.question)) };

  if (name === "recent_orders") {
    const page = await listOrders(q, {
      orgId: ctx.orgId, from: ctx.period.from, to: ctx.period.to, customer: null, product: null, after: null, limit: ctx.limit,
    });
    return {
      ...base,
      kind: "table",
      columns: [
        { key: "order_ref", label: "Order", format: "text" },
        { key: "order_date", label: "Date", format: "date" },
        { key: "customer", label: "Customer", format: "text" },
        { key: "total", label: "Total", format: "money" },
      ],
      rows: page.orders.map((o) => ({ order_ref: o.order_ref, order_date: o.order_date, customer: o.customer, total: o.total })),
    };
  }

  if (name === "my_draft") return { ...base, kind: "draft", draft: await src.draft() };

  if (name === "my_imports") {
    // Only the caller's own imports, as get_import_status.
    const imports = await q<ImportItem>(
      `SELECT im.import_id, im.status, im.total_rows,
              count(r.*) FILTER (WHERE r.status = 'imported')::int AS imported,
              count(r.*) FILTER (WHERE r.status = 'failed')::int AS failed,
              to_char(im.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at
       FROM imports AS im
       LEFT JOIN import_rows AS r ON r.org_id = im.org_id AND r.import_id = im.import_id
       WHERE im.org_id = $1 AND im.started_by = $2
       GROUP BY im.import_id, im.status, im.total_rows, im.created_at
       ORDER BY im.created_at DESC LIMIT 5`,
      [ctx.orgId, ctx.userId],
    );
    return { ...base, kind: "imports", imports };
  }

  // reports: the company's runs, as get_report_status.
  const reports = await q<ReportItem>(
    `SELECT report_id,
            CASE WHEN to_year IS NULL OR to_year = year THEN year::text ELSE year || '-' || to_year END AS years,
            status, current_step, steps_done, steps_total,
            to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at
     FROM sales_reports WHERE org_id = $1 ORDER BY created_at DESC LIMIT 5`,
    [ctx.orgId],
  );
  return { ...base, kind: "reports", reports };
}

/** A one-line text version of a panel, for the model and for hosts without widgets. */
export function describePanel(panel: Panel, money: (n: number) => string): string {
  switch (panel.kind) {
    case "kpis":
      return panel.items
        .map((k) => `${k.label} ${k.format === "money" ? money(k.value) : k.value.toLocaleString("en")}${k.change === null ? "" : ` (${k.change >= 0 ? "+" : ""}${Math.round(k.change * 100)}%)`}`)
        .join("; ");
    case "bars":
      if (panel.rows.length === 0) return panel.note ?? "no data in this period";
      return panel.rows
        .slice(0, 12)
        .map((r) => `${r.label}${r.projected ? " (projected)" : ""} ${money(r.value)}`)
        .join("; ");
    case "table":
      return panel.rows.length === 0 ? "none" : `${panel.rows.length} row(s): ${panel.rows.slice(0, 5).map((r) => String(Object.values(r)[0])).join(", ")}`;
    case "draft":
      return panel.draft === null || panel.draft.lines.length === 0 ? "no draft order" : `${panel.draft.lines.length} line(s) for ${panel.draft.customer ?? "no customer yet"}, ${money(panel.draft.total)}`;
    case "imports":
      return panel.imports.length === 0 ? "no imports" : panel.imports.map((i) => `${i.import_id} ${i.status} (${i.imported} imported, ${i.failed} failed)`).join("; ");
    case "reports":
      return panel.reports.length === 0 ? "no reports" : panel.reports.map((r) => `${r.years} ${r.status.replaceAll("_", " ")} (${r.report_id})`).join("; ");
  }
}
