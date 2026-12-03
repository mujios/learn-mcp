import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../tenant/context";
import type { TenantDatabase } from "../tenant/router";
import { ORDER_REF, createOrder, decodeCursor, getOrder, listOrders } from "../sales/orders";
import { type QuestionName, answerQuestion } from "../sales/questions";
import { toolError, toolResult } from "./results";
import { formatRows, handled } from "./sales";

const CURRENCY = "PKR";
const PAGE_DEFAULT = 10;
const PAGE_MAX = 25;
const SUMMARY_DEFAULT = 12;
const SUMMARY_MAX = 50;
const LINES_MAX = 20;
const QUANTITY_MAX = 10_000;

const isoDate = z.iso.date().describe("A calendar date as YYYY-MM-DD.");
const searchText = z.string().trim().min(1).max(100);

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

/** get_sales_summary reuses the fixed queries behind answer_business_question. */
const SUMMARY_QUESTIONS = {
  month: "monthly_revenue",
  product: "top_products",
  customer: "best_customers",
} as const satisfies Record<string, QuestionName>;

const orderSchema = z.object({
  order_ref: z.string(),
  order_date: z.string(),
  customer: z.string(),
  city: z.string(),
  lines: z.number(),
  total: z.number(),
});

/** Paged listing, summaries and creating an order. All go through the tenant router (forTenant). */
export function registerOrderTools(server: McpServer, db: TenantDatabase, ctx: TenantContext): void {
  const orgId = ctx.orgId;

  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description:
        "List the company's orders, newest first, a page at a time: reference, date, " +
        "customer, number of lines and total. Filter by dates, by part of a customer's name " +
        "or by part of a product's name. If the result has nextCursor, pass it back as " +
        "`cursor` (with the same filters) for the next page; only fetch more pages when the " +
        "user wants them. For totals and rankings use get_sales_summary instead.",
      inputSchema: z.object({
        from: isoDate.optional(),
        to: isoDate.optional(),
        customer: searchText.optional().describe("Part of a customer's name, e.g. 'Karachi'."),
        product: searchText.optional().describe("Part of a product's name, e.g. 'rice'."),
        cursor: z.string().max(200).optional().describe("nextCursor from the previous page."),
        limit: z.number().int().min(1).max(PAGE_MAX).default(PAGE_DEFAULT),
      }),
      outputSchema: z.object({
        orders: z.array(orderSchema),
        nextCursor: z.string().nullable(),
        currency: z.string(),
      }),
      annotations: READ_ONLY,
    },
    handled("list_orders", async ({ from, to, customer, product, cursor, limit }) => {
      const after = cursor === undefined ? null : decodeCursor(cursor);
      if (cursor !== undefined && after === null) {
        return toolError("That cursor isn't valid. Start again without a cursor to get the first page.");
      }
      const page = await db.run((query) =>
        listOrders(query, {
          orgId,
          from: from ?? null,
          to: to ?? null,
          customer: customer ?? null,
          product: product ?? null,
          after,
          limit,
        }),
      );
      const lines = page.orders.map(
        (o) => `- ${o.order_ref}, ${o.order_date}, ${o.customer} (${o.city}): ${o.lines} line(s), ${o.total}`,
      );
      const more = page.nextCursor === null ? "No more orders." : "More orders: pass nextCursor as cursor.";
      const text =
        page.orders.length === 0
          ? "No orders match."
          : `${page.orders.length} order(s), amounts in ${CURRENCY}:\n${lines.join("\n")}\n${more}`;
      return toolResult(text, { ...page, currency: CURRENCY });
    }),
  );

  server.registerTool(
    "get_order",
    {
      title: "Get one order",
      description:
        "Show one order in full, by its reference (for example SO-1001): date, customer and " +
        "every line with its price. Use list_orders first if you don't know the reference.",
      inputSchema: z.object({
        order_ref: z.string().trim().regex(ORDER_REF, "An order reference like SO-1001."),
      }),
      outputSchema: z.object({
        order_ref: z.string(),
        order_date: z.string(),
        customer: z.string(),
        customer_email: z.string(),
        city: z.string(),
        lines: z.array(
          z.object({
            line_no: z.number(),
            product: z.string(),
            quantity: z.number(),
            unit_price: z.number(),
            amount: z.number(),
          }),
        ),
        total: z.number(),
        currency: z.string(),
      }),
      annotations: READ_ONLY,
    },
    handled("get_order", async ({ order_ref }) => {
      const order = await db.run((query) => getOrder(query, orgId, order_ref));
      // Identical whether the order doesn't exist or is another company's.
      if (order === null) {
        return toolError(`No order ${order_ref} in your company. Use list_orders to find the reference.`);
      }
      const detail = order.lines
        .map((l) => `- ${l.quantity} × ${l.product} at ${l.unit_price} = ${l.amount}`)
        .join("\n");
      return toolResult(
        `Order ${order.order_ref}, ${order.order_date}, ${order.customer} (${order.city}), total ` +
          `${order.total} ${CURRENCY}:\n${detail}`,
        { ...order, currency: CURRENCY },
      );
    }),
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Sales summary",
      description:
        "Total sales grouped by month, by product or by customer, optionally for a date " +
        "range, biggest first (months in date order). Use it for 'how did we do' questions " +
        "and rankings; use list_orders to see individual orders.",
      inputSchema: z.object({
        by: z.enum(["month", "product", "customer"]),
        from: isoDate.optional(),
        to: isoDate.optional(),
        limit: z.number().int().min(1).max(SUMMARY_MAX).default(SUMMARY_DEFAULT),
      }),
      outputSchema: z.object({
        by: z.enum(["month", "product", "customer"]),
        currency: z.string(),
        rows: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.null()]))),
        revenue: z.number(),
      }),
      annotations: READ_ONLY,
    },
    handled("get_sales_summary", async ({ by, from, to, limit }) => {
      if (from !== undefined && to !== undefined && from > to) {
        return toolError(`"from" (${from}) is after "to" (${to}). Swap them and ask again.`);
      }
      const rows = await db.run((query) =>
        answerQuestion(query, {
          orgId,
          question: SUMMARY_QUESTIONS[by],
          from: from ?? null,
          to: to ?? null,
          limit,
        }),
      );
      const revenue = Math.round(rows.reduce((sum, row) => sum + Number(row.revenue ?? 0), 0) * 100) / 100;
      const text =
        rows.length === 0
          ? "No sales in this period."
          : `Sales by ${by}, amounts in ${CURRENCY} (these rows total ${revenue}):\n${formatRows(rows)}`;
      return toolResult(text, { by, currency: CURRENCY, rows, revenue });
    }),
  );

  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Record a new order for an existing customer of the company: the customer's email " +
        "and one line per product with a quantity. Prices are today's catalog prices, set " +
        "by the server. Only call it when the user clearly asks to place or record an " +
        "order, and confirm the customer, products and quantities with them first. If a " +
        "customer or product isn't found, ask the user rather than guessing.",
      inputSchema: z.object({
        customer_email: z.email().max(200).describe("The customer's email address."),
        lines: z
          .array(
            z.object({
              product: z.string().trim().min(1).max(200).describe("The product's exact name."),
              quantity: z.number().int().min(1).max(QUANTITY_MAX),
            }),
          )
          .min(1)
          .max(LINES_MAX)
          .refine(
            (lines) => new Set(lines.map((l) => l.product.toLowerCase())).size === lines.length,
            "List each product once, with its total quantity.",
          ),
        order_date: isoDate.optional().describe("Defaults to today."),
      }),
      outputSchema: z.object({
        order_ref: z.string(),
        order_date: z.string(),
        customer: z.string(),
        lines: z.array(
          z.object({
            line_no: z.number(),
            product: z.string(),
            quantity: z.number(),
            unit_price: z.number(),
            amount: z.number(),
          }),
        ),
        total: z.number(),
      }),
      // It adds a row and changes nothing that exists; calling it twice makes two orders.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    handled("create_order", async ({ customer_email, lines, order_date }) => {
      const orderDate = order_date ?? new Date().toISOString().slice(0, 10);
      const result = await db.run(
        (query) => createOrder(query, { orgId, customerEmail: customer_email, orderDate, lines }),
        { readOnly: false },
      );
      if (result.status === "unknown_customer") {
        return toolError(
          `No customer with the email ${customer_email} in ${ctx.companyName}. Nothing was ` +
            "saved. Ask the user for the right email (best_customers in answer_business_question lists customers).",
        );
      }
      if (result.status === "unknown_products") {
        return toolError(
          `No product named ${result.products.map((p) => `"${p}"`).join(", ")} in the catalog. ` +
            "Nothing was saved. Check the exact names (slow_movers in answer_business_question " +
            "lists every product) and ask the user.",
        );
      }
      const { order } = result;
      const detail = order.lines
        .map((l) => `- ${l.quantity} × ${l.product} at ${l.unit_price} = ${l.amount}`)
        .join("\n");
      return toolResult(
        `Created order ${order.order_ref} for ${order.customer} on ${order.order_date}, total ` +
          `${order.total} ${CURRENCY}:\n${detail}`,
        order,
      );
    }),
  );
}
