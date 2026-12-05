/**
 * The widgets, served as MCP Apps UI resources (ui://...). Each is one
 * self-contained HTML file built by `yarn build:widgets` (React, the
 * ext-apps client and the CSS inlined) and bundled into the Worker as text.
 *
 * A tool points at one of these with _meta.ui.resourceUri; the host reads
 * the resource and renders it in a sandboxed iframe next to the tool's
 * result. Hosts without MCP Apps ignore the pointer and show the tool's text.
 *
 * The HTML is the same for every company: it holds no data. A widget's data
 * only ever arrives as a tool result, for the caller's own company.
 */
import { RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import dashboard from "../../dist/widgets/dashboard/index.html";
import leaseCard from "../../dist/widgets/lease-card/index.html";
import planUsage from "../../dist/widgets/plan-usage/index.html";
import rentRoll from "../../dist/widgets/rent-roll/index.html";
import ticketForm from "../../dist/widgets/ticket-form/index.html";

/** The version is in the URI, so a host that caches a widget fetches the new one after a change. */
export const WIDGET_URIS = {
  rentRoll: "ui://stockroom-lettings/rent-roll-v1.html",
  leaseCard: "ui://stockroom-lettings/lease-card-v1.html",
  ticketForm: "ui://stockroom-lettings/ticket-form-v1.html",
  dashboard: "ui://stockroom-lettings/dashboard-v1.html",
  planUsage: "ui://stockroom-lettings/plan-usage-v1.html",
} as const;

const WIDGETS = [
  { uri: WIDGET_URIS.rentRoll, name: "Rent roll", html: rentRoll, description: "The month's rent: paid, owed and overdue, per lease." },
  { uri: WIDGET_URIS.leaseCard, name: "Lease card", html: leaseCard, description: "One lease: unit, tenant, rent, balance, open invoices, payments." },
  { uri: WIDGET_URIS.ticketForm, name: "Ticket form", html: ticketForm, description: "A form to open a maintenance ticket." },
  { uri: WIDGET_URIS.dashboard, name: "Portfolio dashboard", html: dashboard, description: "A dashboard composed for the question: KPI cards, charts and tables." },
  { uri: WIDGET_URIS.planUsage, name: "Plan and usage", html: planUsage, description: "The company's plan and this month's usage. No checkout inside." },
];

export function registerWidgetResources(server: McpServer): void {
  for (const widget of WIDGETS) {
    registerAppResource(
      server,
      widget.name,
      widget.uri,
      {
        description: widget.description,
        // No external origins at all: the default CSP blocks every network
        // request from the iframe, and the widget needs none (it reaches our
        // server only through the host, with callServerTool).
        _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] } } },
      },
      async () => ({
        contents: [{ uri: widget.uri, mimeType: RESOURCE_MIME_TYPE, text: widget.html }],
      }),
    );
  }
}
