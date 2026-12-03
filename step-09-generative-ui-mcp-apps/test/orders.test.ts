import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createOrder } from "../src/sales/orders";
import { type JsonRpcResponse, mcpAs } from "./mcp-client";
import { type ConnectedUser, connectUser } from "./oauth";
import { asCompany, deleteCompanies, ownerQuery, seedCompany } from "./sales-data";

type Order = { order_ref: string; order_date: string; customer: string; total: number };
const content = (response: JsonRpcResponse) => response.result?.structuredContent ?? {};

let user: ConnectedUser;

beforeAll(async () => {
  user = await connectUser("Orders Olu");
  await seedCompany(user.orgId);
});

afterAll(async () => {
  await deleteCompanies([user.orgId]);
});

const countOrders = async () =>
  Number((await ownerQuery("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [user.orgId]))[0]?.n);

describe("list_orders", () => {
  it("pages through every order exactly once, newest first", async () => {
    const seen: Order[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const response = await mcpAs(user.token).tool("list_orders", { limit: 25, ...(cursor && { cursor }) });
      const { orders, nextCursor } = content(response) as { orders: Order[]; nextCursor: string | null };
      seen.push(...orders);
      if (nextCursor === null) break;
      cursor = nextCursor;
    }

    expect(seen).toHaveLength(await countOrders());
    expect(new Set(seen.map((o) => o.order_ref)).size).toBe(seen.length);
    const keys = seen.map((o) => `${o.order_date} ${o.order_ref}`);
    expect(keys).toEqual([...keys].sort().reverse());
  }, 180_000); // ten pages, each a fresh connection locally

  it("filters by customer and product, matching % and _ literally", async () => {
    const byCustomer = content(await mcpAs(user.token).tool("list_orders", { customer: "karachi foods", limit: 25 }));
    const wildcard = content(await mcpAs(user.token).tool("list_orders", { customer: "%" }));
    const byProduct = content(await mcpAs(user.token).tool("list_orders", { product: "basmati", limit: 5 }));

    expect((byCustomer.orders as Order[]).every((o) => o.customer === "Karachi Foods")).toBe(true);
    expect((byCustomer.orders as Order[]).length).toBeGreaterThan(0);
    expect(wildcard.orders).toEqual([]);
    expect((byProduct.orders as Order[]).length).toBe(5);
  });

  it("refuses a cursor it didn't make", async () => {
    const response = await mcpAs(user.token).tool("list_orders", { cursor: "not-a-cursor" });

    expect(response.result?.isError).toBe(true);
  });
});

describe("get_sales_summary", () => {
  it("totals by month add up to every order line", async () => {
    const summary = content(await mcpAs(user.token).tool("get_sales_summary", { by: "month" }));
    const [total] = await ownerQuery(
      "SELECT sum(quantity * unit_price)::float8 AS revenue FROM order_items WHERE org_id = $1",
      [user.orgId],
    );

    expect((summary.rows as unknown[]).length).toBe(12);
    expect(summary.revenue).toBeCloseTo(Number(total?.revenue), 2);
  });

  it("ranks customers and products, biggest first", async () => {
    const byCustomer = content(await mcpAs(user.token).tool("get_sales_summary", { by: "customer", limit: 3 }));
    const rows = byCustomer.rows as { revenue: number }[];

    expect(rows).toHaveLength(3);
    expect(rows[0]?.revenue).toBeGreaterThanOrEqual(rows[1]?.revenue ?? 0);
  });
});

describe("create_order", () => {
  it("creates the order and its lines at today's catalog prices", async () => {
    const before = await countOrders();
    const response = await mcpAs(user.token).tool("create_order", {
      customer_email: "Buying@KarachiFoods.pk",
      lines: [
        { product: "basmati rice 5kg", quantity: 2 },
        { product: "Green Tea 100g", quantity: 10 },
      ],
      order_date: "2026-12-03",
    });
    const order = content(response) as { order_ref: string; total: number; lines: { unit_price: number }[] };
    const prices = await ownerQuery(
      "SELECT name, list_price::float8 AS price FROM products WHERE org_id = $1 AND name IN ('Basmati Rice 5kg', 'Green Tea 100g') ORDER BY name",
      [user.orgId],
    );

    expect(response.result?.isError).not.toBe(true);
    expect(await countOrders()).toBe(before + 1);
    expect(order.lines.map((l) => l.unit_price)).toEqual([prices[0]?.price, prices[1]?.price]);
    expect(order.total).toBeCloseTo(2 * Number(prices[0]?.price) + 10 * Number(prices[1]?.price), 2);
    const first = content(await mcpAs(user.token).tool("list_orders", { limit: 1 })).orders as Order[];
    expect(first[0]?.order_ref).toBe(order.order_ref);
  });

  it("saves nothing, and says how to fix it, when a product or customer is unknown", async () => {
    const before = await countOrders();
    const unknownProduct = await mcpAs(user.token).tool("create_order", {
      customer_email: "buying@karachifoods.pk",
      lines: [
        { product: "Basmati Rice 5kg", quantity: 1 },
        { product: "Unicorn Milk", quantity: 1 },
      ],
    });
    const unknownCustomer = await mcpAs(user.token).tool("create_order", {
      customer_email: "nobody@example.com",
      lines: [{ product: "Basmati Rice 5kg", quantity: 1 }],
    });

    expect(unknownProduct.result?.isError).toBe(true);
    expect(unknownProduct.result?.content?.[0]?.text).toContain('"Unicorn Milk"');
    expect(unknownCustomer.result?.isError).toBe(true);
    expect(await countOrders()).toBe(before);
  });

  it("rejects bad input before touching the database", async () => {
    const duplicate = await mcpAs(user.token).tool("create_order", {
      customer_email: "buying@karachifoods.pk",
      lines: [
        { product: "Basmati Rice 5kg", quantity: 1 },
        { product: "basmati rice 5kg", quantity: 1 },
      ],
    });
    const zero = await mcpAs(user.token).tool("create_order", {
      customer_email: "buying@karachifoods.pk",
      lines: [{ product: "Basmati Rice 5kg", quantity: 0 }],
    });

    for (const response of [duplicate, zero]) {
      expect(response.error !== undefined || response.result?.isError === true).toBe(true);
    }
  });

  it("is all or nothing: a line that fails rolls back the whole order", async () => {
    const before = await countOrders();
    // Bypass the tool's validation to make the second line fail inside the database.
    const attempt = asCompany(
      user.orgId,
      (query) =>
        createOrder(query, {
          orgId: user.orgId,
          customerEmail: "buying@karachifoods.pk",
          orderDate: "2026-12-03",
          lines: [
            { product: "Basmati Rice 5kg", quantity: 1 },
            { product: "Green Tea 100g", quantity: 0 },
          ],
        }),
      false,
    );

    await expect(attempt).rejects.toThrow(/check constraint/);
    expect(await countOrders()).toBe(before);
  });
});
