import { type McpServer, ResourceNotFoundError, ResourceTemplate } from "@modelcontextprotocol/server";
import { type OrderDetail, getOrder, listOrders } from "../sales/orders";
import type { TenantContext } from "../tenant/context";
import type { TenantDatabase } from "../tenant/router";

export const ORDER_URI_TEMPLATE = "order://{order_ref}";
export const orderUri = (orderRef: string): string => `order://${orderRef}`;

/** resources/list offers the most recent orders to attach; list_orders pages through all. */
const RESOURCE_LIST_MAX = 25;
const MARKDOWN = "text/markdown";

function orderAsMarkdown(order: OrderDetail, currency: string): string {
  return [
    `# Order ${order.order_ref}`,
    "",
    `- Date: ${order.order_date}`,
    `- Customer: ${order.customer} <${order.customer_email}>, ${order.city}`,
    "",
    `| # | Product | Quantity | Unit price (${currency}) | Amount |`,
    "| --- | --- | --- | --- | --- |",
    ...order.lines.map((l) => `| ${l.line_no} | ${l.product} | ${l.quantity} | ${l.unit_price} | ${l.amount} |`),
    "",
    `**Total: ${order.total} ${currency}**`,
  ].join("\n");
}

/** The same message for "doesn't exist" and "another company's": a guess learns nothing. */
const notFound = (uri: string) =>
  new ResourceNotFoundError(uri, `No order at ${uri} in your company.`);

/**
 * Orders as resources at order://{order_ref}, for the host or user to attach.
 * Read through the tenant router like every tool, so a guessed URI from
 * another company is simply not found.
 */
export function registerOrderResources(server: McpServer, db: TenantDatabase, ctx: TenantContext): void {
  server.registerResource(
    "order",
    new ResourceTemplate(ORDER_URI_TEMPLATE, {
      list: async () => {
        const page = await db.run((query) =>
          listOrders(query, {
            orgId: ctx.orgId,
            from: null,
            to: null,
            customer: null,
            product: null,
            after: null,
            limit: RESOURCE_LIST_MAX,
          }),
        );
        return {
          resources: page.orders.map((order) => ({
            uri: orderUri(order.order_ref),
            name: order.order_ref,
            title: `${order.order_ref}: ${order.customer}, ${order.order_date}`,
            description: `Order of ${order.lines} line(s), total ${order.total}`,
            mimeType: MARKDOWN,
          })),
        };
      },
    }),
    {
      title: "Sales order",
      description: "One sales order as Markdown: date, customer, every line and the total.",
      mimeType: MARKDOWN,
    },
    async (uri, variables) => {
      // Template variables are untrusted input, like tool arguments.
      const orderRef = variables.order_ref;
      if (typeof orderRef !== "string") throw notFound(uri.href);
      const order = await db.run((query) => getOrder(query, ctx.orgId, orderRef));
      if (order === null) throw notFound(uri.href);
      return { contents: [{ uri: uri.href, mimeType: MARKDOWN, text: orderAsMarkdown(order, "PKR") }] };
    },
  );
}
