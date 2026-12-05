/**
 * MCP Apps: the ui:// resources, the tools that point at them, the order
 * form's data, and the calls a widget makes back through the host (which
 * reach the server as ordinary tools/call requests with the user's token).
 */
import { RESOURCE_MIME_TYPE, RESOURCE_URI_META_KEY } from "@modelcontextprotocol/ext-apps/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WIDGET_URIS } from "../src/widgets/resources";
import { type JsonRpcResponse, mcpAs } from "./mcp-client";
import { type ConnectedUser, connectUser } from "./oauth";
import { asOwner, deleteCompanies, seedCompany } from "./sales-data";

const content = (response: JsonRpcResponse) => response.result?.structuredContent ?? {};
const text = (response: JsonRpcResponse) => response.result?.content?.[0]?.text ?? "";
type ToolInfo = { name: string; _meta?: Record<string, unknown> & { ui?: { resourceUri?: string } } };
const B_CUSTOMER = "Widget Marker B";

let a: ConnectedUser;
let b: ConnectedUser;

beforeAll(async () => {
  [a, b] = await Promise.all([connectUser("Widgets A"), connectUser("Widgets B")]);
  await Promise.all([seedCompany(a.orgId), seedCompany(b.orgId)]);
  await asOwner((query) =>
    query("INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, 9001, $2, 'marker@b.example', 'B City')", [
      b.orgId,
      B_CUSTOMER,
    ]),
  );
});

afterAll(async () => {
  await deleteCompanies([a.orgId, b.orgId]);
});

describe("ui:// resources", () => {
  it("lists every widget as an MCP Apps resource", async () => {
    const response = await mcpAs(a.token).call("resources/list");
    const widgets = (response.result?.resources ?? []).filter((r) => r.uri.startsWith("ui://"));

    expect(widgets.map((w) => w.uri).sort()).toEqual(Object.values(WIDGET_URIS).sort());
    for (const widget of widgets) expect(widget.mimeType).toBe(RESOURCE_MIME_TYPE);
  });

  it.each(Object.values(WIDGET_URIS))("%s is one self-contained HTML file: no external scripts or styles", async (uri) => {
    const response = await mcpAs(a.token).call("resources/read", { uri });
    const [page] = response.result?.contents ?? [];

    expect(page?.mimeType).toBe(RESOURCE_MIME_TYPE);
    expect(page?.text).toMatch(/^<!doctype html>/i);
    expect(page?.text).not.toMatch(/<script[^>]+\bsrc=/i);
    expect(page?.text).not.toMatch(/<link[^>]+rel="stylesheet"/i);
    expect(page?.text).not.toContain("window.openai");
  });

  it("serves every company the same HTML: a widget holds no data", async () => {
    const [forA, forB] = await Promise.all([
      mcpAs(a.token).call("resources/read", { uri: WIDGET_URIS.orderForm }),
      mcpAs(b.token).call("resources/read", { uri: WIDGET_URIS.orderForm }),
    ]);

    expect(forA.result?.contents?.[0]?.text).toBe(forB.result?.contents?.[0]?.text);
    expect(forA.result?.contents?.[0]?.text).not.toContain(B_CUSTOMER);
  });
});

describe("tools linked to widgets", () => {
  it("points list_orders, get_sales_summary and open_order_form at their widget (new and older keys)", async () => {
    const response = await mcpAs(a.token).call("tools/list");
    const tools = (response.result?.tools ?? []) as ToolInfo[];
    const uiOf = (name: string) => tools.find((t) => t.name === name)?._meta;

    for (const [tool, uri] of [
      ["list_orders", WIDGET_URIS.ordersTable],
      ["get_sales_summary", WIDGET_URIS.salesChart],
      ["open_order_form", WIDGET_URIS.orderForm],
      ["show_dashboard", WIDGET_URIS.dashboard],
    ] as const) {
      expect(uiOf(tool)?.ui?.resourceUri, tool).toBe(uri);
      expect(uiOf(tool)?.[RESOURCE_URI_META_KEY], tool).toBe(uri);
    }
    // create_order has no screen of its own: the form calls it.
    expect(uiOf("create_order")?.ui).toBeUndefined();
  });

  it("still returns complete text with each widget's data, for hosts without screens", async () => {
    const [orders, summary] = await Promise.all([
      mcpAs(a.token).tool("list_orders", { limit: 3 }),
      mcpAs(a.token).tool("get_sales_summary", { by: "month" }),
    ]);

    expect(text(orders)).toMatch(/3 order\(s\)/);
    expect((content(orders).orders as unknown[]).length).toBe(3);
    expect(text(summary)).toContain("Sales by month");
    expect(content(summary).rows).toHaveLength(12);
  });
});

describe("the order form", () => {
  it("returns the company's customers and catalog, and fills in what the model passed", async () => {
    const response = await mcpAs(a.token).tool("open_order_form", {
      customer_email: "Orders@LahoreMart.pk",
      lines: [
        { product: "basmati rice 5kg", quantity: 10 },
        { product: "Unicorn Food", quantity: 2 },
      ],
    });
    const data = content(response);

    expect((data.customers as unknown[]).length).toBe(18);
    expect((data.products as unknown[]).length).toBe(20);
    expect(data.customer_email).toBe("orders@lahoremart.pk");
    // Names are matched to the catalog's spelling; unknown products are left out, and said so.
    expect(data.lines).toEqual([{ product: "Basmati Rice 5kg", quantity: 10 }]);
    expect(text(response)).toContain("weren't in the catalog");
    expect(text(response)).toContain("Nothing is saved");
  });

  it("never offers or prefills another company's customer", async () => {
    const response = await mcpAs(a.token).tool("open_order_form", { customer_email: "marker@b.example" });

    expect(content(response).customer_email).toBeNull();
    expect(JSON.stringify(response)).not.toContain(B_CUSTOMER);
    expect(text(response)).toContain("isn't a customer");
  });

  it("the widget's create_order call places an order, priced by the server", async () => {
    // Exactly the call OrderForm makes through the host when the user presses Place order.
    const response = await mcpAs(a.token).tool("create_order", {
      customer_email: "orders@lahoremart.pk",
      lines: [{ product: "Basmati Rice 5kg", quantity: 2 }],
    });

    const form = await mcpAs(a.token).tool("open_order_form", {});
    const rice = (content(form).products as { name: string; list_price: number }[]).find(
      (p) => p.name === "Basmati Rice 5kg",
    );

    expect(response.result?.isError).not.toBe(true);
    // Today's catalog price, the one the form showed, not anything the widget sent.
    expect(content(response)).toMatchObject({ customer: "Lahore Mart", total: 2 * rice!.list_price });
  });

  it("a widget call made with A's token can't use B's customer", async () => {
    const response = await mcpAs(a.token).tool("create_order", {
      customer_email: "marker@b.example",
      lines: [{ product: "Basmati Rice 5kg", quantity: 1 }],
    });

    expect(response.result?.isError).toBe(true);
    expect(text(response)).toContain("No customer with the email");
  });
});
