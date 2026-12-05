/**
 * portfolio_dashboard: generative UI (step 19) for the property product.
 * The user asks ("how are we doing?", "what needs my attention?"); the model
 * picks panels; the server fills them with the company's own data; one
 * dashboard widget draws any combination. Read-only, company from the token.
 */
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { PANEL_GUIDE, PANEL_NAMES, type PanelName, buildPanel } from "../property/dashboard";
import { readSettings } from "../settings/settings";
import type { TenantContext } from "../tenant/context";
import type { TenantDatabase } from "../tenant/router";
import type { Dashboard, Panel } from "../ui/types";
import { WIDGET_URIS } from "../widgets/resources";
import { handled, toolResult } from "./results";

const DESCRIPTION =
  "Show a dashboard of the portfolio built for the user's question: you choose the panels, the server fills " +
  "them with live data, and hosts with screens draw one dashboard (others get the numbers as text). Use it for " +
  "'how are we doing?', 'what needs my attention?', a morning overview, or any question that needs several views " +
  "at once. For the month's full rent roll use rent_roll; for one lease, get_lease.\n\nPanels (1 to 6, most " +
  "important first):\n" +
  PANEL_NAMES.map((n) => `- ${n}: ${PANEL_GUIDE[n]}`).join("\n") +
  "\n\nExamples: 'How are we doing?' -> kpis, collections_trend, arrears. 'What needs my attention today?' -> " +
  "arrears, open_tickets, leases_ending. 'What's empty?' -> vacant_units, occupancy_by_property. Write a short " +
  "title that echoes the question.";

function describePanel(panel: Panel, currency: string): string {
  const money = (n: number) => `${Math.round(n).toLocaleString("en")} ${currency}`;
  switch (panel.kind) {
    case "kpis":
      return panel.items
        .map((k) => `${k.label} ${k.format === "money" ? money(k.value) : k.format === "percent" ? `${Math.round(k.value * 100)}%` : k.value}`)
        .join("; ");
    case "bars":
      return panel.rows.length === 0 ? "no data" : panel.rows.map((r) => `${r.label} ${panel.format === "money" ? money(r.value) : r.value}`).join("; ");
    case "table":
      return panel.rows.length === 0 ? "none" : `${panel.rows.length} row(s)`;
    default:
      return "";
  }
}

export function registerDashboardTools(server: McpServer, db: TenantDatabase, ctx: TenantContext): void {
  registerAppTool(
    server,
    "portfolio_dashboard",
    {
      title: "Portfolio dashboard",
      description: DESCRIPTION,
      inputSchema: z.object({
        panels: z.array(z.enum(PANEL_NAMES)).min(1).max(6).describe("The panels, most important first."),
        title: z.string().trim().min(1).max(80).optional(),
        limit: z.number().int().min(3).max(20).default(8).describe("Rows in each table."),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGET_URIS.dashboard } },
    },
    handled("portfolio_dashboard", async ({ panels, title, limit }) => {
      const settings = await readSettings(env.CACHE, db, ctx);
      const today = new Date().toISOString().slice(0, 10);
      const panelCtx = { orgId: ctx.orgId, today, graceDays: settings.grace_days, limit };
      const built = await db.run(async (q) => {
        const out: Panel[] = [];
        for (const name of [...new Set(panels)] as PanelName[]) out.push(await buildPanel(name, panelCtx, q));
        return out;
      });
      const dashboard: Dashboard = {
        title: title ?? `${ctx.companyName}: today`,
        period: { from: today, to: today, label: `as of ${today}` },
        currency: settings.currency,
        panels: built,
      };
      return toolResult(
        [`${dashboard.title} (as of ${today})`, ...built.map((p) => `- ${p.title}: ${describePanel(p, settings.currency)}`)].join("\n"),
        dashboard,
      );
    }),
  );
}
