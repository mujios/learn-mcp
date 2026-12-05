/**
 * MCP Apps: the ui:// resources, the tools that point at them, the ticket
 * form's data, and the calls a widget makes back through the host (which
 * reach the server as ordinary tools/call requests with the user's token).
 */
import { RESOURCE_MIME_TYPE, RESOURCE_URI_META_KEY } from "@modelcontextprotocol/ext-apps/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WIDGET_URIS } from "../src/widgets/resources";
import { type JsonRpcResponse, mcpAs } from "./mcp-client";
import { type ConnectedUser, connectUser } from "./oauth";
import { asOwner, deleteCompanies, seedCompany } from "./property-data";

const content = (response: JsonRpcResponse) => response.result?.structuredContent ?? {};
const text = (response: JsonRpcResponse) => response.result?.content?.[0]?.text ?? "";
type ToolInfo = { name: string; _meta?: Record<string, unknown> & { ui?: { resourceUri?: string } } };
const B_MARKER = "Widget Marker B";

let a: ConnectedUser;
let b: ConnectedUser;

beforeAll(async () => {
  [a, b] = await Promise.all([connectUser("Widgets A"), connectUser("Widgets B")]);
  await Promise.all([seedCompany(a.orgId), seedCompany(b.orgId)]);
  await asOwner((query) =>
    query("UPDATE units SET label = $2 WHERE org_id = $1 AND label = 'A-104'", [b.orgId, B_MARKER]),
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
      mcpAs(a.token).call("resources/read", { uri: WIDGET_URIS.ticketForm }),
      mcpAs(b.token).call("resources/read", { uri: WIDGET_URIS.ticketForm }),
    ]);

    expect(forA.result?.contents?.[0]?.text).toBe(forB.result?.contents?.[0]?.text);
    expect(forA.result?.contents?.[0]?.text).not.toContain(B_MARKER);
  });
});

describe("tools linked to widgets", () => {
  it("points each screen's tool at its widget (new and older keys)", async () => {
    const response = await mcpAs(a.token).call("tools/list");
    const tools = (response.result?.tools ?? []) as ToolInfo[];
    const uiOf = (name: string) => tools.find((t) => t.name === name)?._meta;

    for (const [tool, uri] of [
      ["rent_roll", WIDGET_URIS.rentRoll],
      ["get_lease", WIDGET_URIS.leaseCard],
      ["open_ticket", WIDGET_URIS.ticketForm],
      ["portfolio_dashboard", WIDGET_URIS.dashboard],
      ["get_my_plan", WIDGET_URIS.planUsage],
    ] as const) {
      expect(uiOf(tool)?.ui?.resourceUri, tool).toBe(uri);
      expect(uiOf(tool)?.[RESOURCE_URI_META_KEY], tool).toBe(uri);
    }
    // record_payment has no screen of its own: it's a plain action.
    expect(uiOf("record_payment")?.ui).toBeUndefined();
  });

  it("still returns complete text with each widget's data, for hosts without screens", async () => {
    const [roll, lease] = await Promise.all([mcpAs(a.token).tool("rent_roll"), mcpAs(a.token).tool("get_lease", { unit: "A-101" })]);

    expect(text(roll)).toMatch(/^Rent roll \d{4}-\d{2}: /);
    expect((content(roll).rows as unknown[]).length).toBe(10);
    expect(text(lease)).toContain("Ayesha Khan");
    expect(content(lease)).toMatchObject({ unit: "A-101", currency: "PKR" });
  });
});

describe("the ticket form", () => {
  it("returns the company's units, and fills in what the model passed", async () => {
    const response = await mcpAs(a.token).tool("open_ticket", { unit: "B-202", title: "AC noisy" });
    const data = content(response);

    expect(data.form).toBe(true);
    expect((data.units as unknown[]).length).toBe(12);
    expect(data.prefill).toMatchObject({ unit: "B-202", title: "AC noisy", description: null, priority: "normal" });
    expect(text(response)).toContain("ticket form is open");
  });

  it("never offers another company's units", async () => {
    const response = await mcpAs(a.token).tool("open_ticket", {});
    expect(JSON.stringify(response)).not.toContain(B_MARKER);
  });

  it("the widget's submit call opens the ticket", async () => {
    // Exactly the call TicketForm makes through the host when the user presses Open ticket.
    const response = await mcpAs(a.token).tool("open_ticket", {
      unit: "B-202",
      property: "Gulberg Heights",
      title: "AC noisy",
      description: "Rattles at night.",
      priority: "normal",
    });

    expect(content(response)).toMatchObject({ form: false, unit: "Gulberg Heights B-202", priority: "normal" });
  });

  it("a widget call made with A's token can't reach B's unit", async () => {
    const response = await mcpAs(a.token).tool("open_ticket", { unit: B_MARKER, title: "Leak", description: "Water" });

    expect(response.result?.isError).toBe(true);
    expect(text(response)).toContain(`No unit ${B_MARKER}`);
  });
});
