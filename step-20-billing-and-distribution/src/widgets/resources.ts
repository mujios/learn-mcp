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
import orderForm from "../../dist/widgets/order-form/index.html";
import ordersTable from "../../dist/widgets/orders-table/index.html";
import salesChart from "../../dist/widgets/sales-chart/index.html";
import taskStatus from "../../dist/widgets/task-status/index.html";
import dashboard from "../../dist/widgets/dashboard/index.html";
import planUsage from "../../dist/widgets/plan-usage/index.html";

/** The version is in the URI, so a host that caches a widget fetches the new one after a change. */
export const WIDGET_URIS = {
  ordersTable: "ui://stockroom/orders-table-v1.html",
  salesChart: "ui://stockroom/sales-chart-v1.html",
  orderForm: "ui://stockroom/order-form-v1.html",
  taskStatus: "ui://stockroom/task-status-v1.html",
  dashboard: "ui://stockroom/dashboard-v1.html",
  planUsage: "ui://stockroom/plan-usage-v1.html",
} as const;

const WIDGETS = [
  { uri: WIDGET_URIS.ordersTable, name: "Orders table", html: ordersTable, description: "A table of orders; click one to see its lines." },
  { uri: WIDGET_URIS.salesChart, name: "Sales chart", html: salesChart, description: "A bar chart of sales by month, product or customer." },
  { uri: WIDGET_URIS.orderForm, name: "Order form", html: orderForm, description: "A form to check and place a new order." },
  { uri: WIDGET_URIS.dashboard, name: "Sales dashboard", html: dashboard, description: "A dashboard composed for the question: KPI cards, charts, tables, the draft, imports and reports." },
  { uri: WIDGET_URIS.planUsage, name: "Plan and usage", html: planUsage, description: "The company's plan and this month's usage against its limits. No checkout inside." },
  { uri: WIDGET_URIS.taskStatus, name: "Report progress", html: taskStatus, description: "A sales report run: progress, its question, then the report." },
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
