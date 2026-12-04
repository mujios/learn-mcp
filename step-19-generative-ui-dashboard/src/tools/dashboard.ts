/**
 * show_dashboard (step 19): generative UI. The user asks in plain language;
 * the model picks the panels and the period; the server fills them with the
 * caller's own data and the dashboard widget draws them. One tool, one
 * widget, any combination: the screen comes from the question, not a menu.
 *
 * Governance is the same as every other tool: the company and user come only
 * from the verified token, it is read-only (stockroom:read), every read goes
 * through the tenant router, and the guard logs and audits the call.
 */
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { PANEL_GUIDE, PANEL_NAMES, type PanelName, buildPanel, describePanel } from "../dashboard/panels";
import { PERIOD_PRESETS, customPeriod, presetPeriod } from "../dashboard/period";
import type { Dashboard, DraftPanelData } from "../dashboard/types";
import { readCatalog } from "../sales/catalog";
import { userStateFor } from "../state/access";
import type { TenantContext } from "../tenant/context";
import type { TenantDatabase } from "../tenant/router";
import { WIDGET_URIS } from "../widgets/resources";
import { priced } from "./drafts";
import { toolError, toolResult } from "./results";
import { handled } from "./sales";

const CURRENCY = "PKR";
const MAX_PANELS = 6;
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD.");

const DESCRIPTION =
  "Show a dashboard built for the user's question: you choose the panels and the period, the server " +
  "fills them with the company's live data, and hosts with screens draw them as one dashboard " +
  "(others get the same numbers as text). Use it whenever the user wants an overview, a comparison, " +
  "a forecast or 'how are we doing' — several views at once. For ONE plain list of orders use " +
  "list_orders, and for one regroupable chart use get_sales_summary.\n\nPanels (pick 1 to 6, most " +
  "important first):\n" +
  PANEL_NAMES.map((name) => `- ${name}: ${PANEL_GUIDE[name]}`).join("\n") +
  "\n\nExamples: 'How did we do last quarter?' -> kpis, revenue_trend, top_products with period " +
  "last_quarter. 'Sales forecast for next quarter' -> forecast, kpis with period last_12_months. " +
  "'Who should I call this week?' -> lapsed_customers, top_customers. 'What's happening right now?' " +
  "-> kpis, recent_orders, my_draft, my_imports, reports with period this_month. 'What isn't selling?' " +
  "-> slow_movers, top_products. Write a short title that echoes the user's question.";

export function registerDashboardTools(server: McpServer, db: TenantDatabase, ctx: TenantContext): void {
  registerAppTool(
    server,
    "show_dashboard",
    {
      title: "Show a sales dashboard",
      description: DESCRIPTION,
      inputSchema: z.object({
        panels: z
          .array(z.enum(PANEL_NAMES))
          .min(1)
          .max(MAX_PANELS)
          .describe("The panels to show, most important first. No repeats."),
        period: z
          .enum(PERIOD_PRESETS)
          .default("last_12_months")
          .describe("The period the panels cover, relative to today. Ignored when from and to are given."),
        from: isoDate.optional().describe("Start date, for an exact period (with `to`)."),
        to: isoDate.optional().describe("End date, for an exact period (with `from`)."),
        title: z.string().trim().min(1).max(80).optional().describe("A short title echoing the question, e.g. 'How Q3 went'."),
        limit: z.number().int().min(3).max(10).default(5).describe("Rows in each chart or table."),
      }),
      outputSchema: z.object({
        title: z.string(),
        period: z.object({ from: z.string(), to: z.string(), label: z.string() }),
        currency: z.string(),
        panels: z.array(z.looseObject({ id: z.string(), kind: z.string(), title: z.string() })),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGET_URIS.dashboard } },
    },
    handled("show_dashboard", async ({ panels, period, from, to, title, limit }) => {
      const unique = [...new Set(panels)] as PanelName[];
      if ((from === undefined) !== (to === undefined)) {
        return toolError("Give both `from` and `to` for an exact period, or neither and use `period`.");
      }
      const today = new Date();
      const chosen = from !== undefined && to !== undefined ? customPeriod(from, to) : presetPeriod(period, today);
      if ("error" in chosen) return toolError(chosen.error);

      // The draft lives in the user's own Durable Object (named from the verified company and user).
      const draft = async (): Promise<DraftPanelData | null> => {
        const [stored, catalog] = await Promise.all([
          userStateFor(env, ctx).getDraft(),
          db.run((query) => readCatalog(query, ctx.orgId)),
        ]);
        if (stored === null) return null;
        const view = priced(stored, catalog);
        return { customer: view.customer, lines: view.lines.map((l) => ({ product: l.product, quantity: l.quantity, amount: l.amount })), total: view.total, expires_at: view.expires_at };
      };

      const panelContext = { orgId: ctx.orgId, userId: ctx.userId, period: chosen, currentMonth: today.toISOString().slice(0, 7), limit };
      // One read-only transaction for every Neon panel; the draft is read from its Durable Object.
      const built = await db.run(async (query) => {
        const out = [];
        for (const name of unique) out.push(await buildPanel(name, panelContext, { query, draft }));
        return out;
      });

      const dashboard: Dashboard = {
        title: title ?? `Sales: ${chosen.label}`,
        period: { from: chosen.from, to: chosen.to, label: chosen.label },
        currency: CURRENCY,
        panels: built,
      };
      const money = (n: number) => `${Math.round(n).toLocaleString("en")} ${CURRENCY}`;
      const text = [
        `${dashboard.title} (${chosen.label}: ${chosen.from} to ${chosen.to})`,
        ...built.map((p) => `- ${p.title}: ${describePanel(p, money)}`),
      ].join("\n");
      return toolResult(text, dashboard);
    }),
  );
}
