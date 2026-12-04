/**
 * MCP Events: events/list, poll with cursors, webhook subscriptions (with the
 * verification handshake and Standard Webhooks signatures), the threshold
 * event, duplicates, delivery-time authorization, and company isolation.
 *
 * Webhook endpoints are faked by intercepting fetch for https://hooks.test/…:
 * the fake answers verification challenges and records every delivery.
 */
import { createExecutionContext, createMessageBatch, env, getQueueResult } from "cloudflare:test";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { EventsMessage } from "../src/events/emit";
import worker from "../src/index";
import { type JsonRpcResponse, callMcp, mcpAs } from "./mcp-client";
import { type ConnectedUser, companyAdmin, connectUser, reconnect } from "./oauth";
import { asOwner, deleteCompanies, seedCompany } from "./sales-data";

vi.setConfig({ testTimeout: 300_000 });

type Result = Record<string, unknown> & { events?: Occurrence[]; cursor?: string };
type Occurrence = { eventId: string; name: string; timestamp: string; data: Record<string, unknown> };
const result = (r: JsonRpcResponse) => (r.result ?? {}) as Result;
const text = (r: JsonRpcResponse) => r.result?.content?.[0]?.text ?? "";
const call = (user: ConnectedUser, method: string, params: Record<string, unknown>) => callMcp(method, params, user.token);
const secret = () => `whsec_${btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))}`;

// --- A fake webhook receiver -----------------------------------------------------------
type Delivery = { url: string; headers: Record<string, string>; body: string };
let deliveries: Delivery[] = [];
/** URLs that refuse to echo the verification challenge. */
const refusing = new Set<string>();
const realFetch = globalThis.fetch;

beforeEach(() => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith("https://hooks.test/")) return realFetch(input as RequestInfo, init);
    const body = String(init?.body ?? "");
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const parsed = JSON.parse(body) as { type?: string; challenge?: string };
    if (parsed.type === "verification") {
      return refusing.has(url) ? new Response("no", { status: 200 }) : Response.json({ challenge: parsed.challenge });
    }
    deliveries.push({ url, headers, body });
    return new Response(null, { status: 204 });
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** Verifies a Standard Webhooks signature the way a receiver must. */
async function signatureValid(d: Delivery, whsec: string): Promise<boolean> {
  const key = await crypto.subtle.importKey(
    "raw", Uint8Array.from(atob(whsec.slice(6)), (c) => c.charCodeAt(0)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${d.headers["webhook-id"]}.${d.headers["webhook-timestamp"]}.${d.body}`));
  return d.headers["webhook-signature"] === `v1,${btoa(String.fromCharCode(...new Uint8Array(mac)))}`;
}

async function until<T>(check: () => Promise<T | undefined>, tries = 40): Promise<T> {
  for (let i = 0; i < tries; i++) {
    const value = await check();
    if (value !== undefined) return value;
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw new Error("condition never met");
}

/** Runs the events queue consumer on messages directly. */
async function deliverDirect(messages: EventsMessage[], attempts = 1) {
  const batch = createMessageBatch("learn-mcp-step-15-events", messages.map((body, i) => ({ id: `m-${crypto.randomUUID()}-${i}`, timestamp: new Date(), attempts, body })));
  const ctx = createExecutionContext();
  await (worker.queue as ExportedHandlerQueueHandler<Env>)(batch as MessageBatch<unknown>, env, ctx);
  return getQueueResult(batch, ctx);
}

const order = (user: ConnectedUser, quantity = 1) =>
  mcpAs(user.token).tool("create_order", { customer_email: "orders@lahoremart.pk", lines: [{ product: "Green Tea 100g", quantity }] });

let a: ConnectedUser;
let b: ConnectedUser; // another company

beforeAll(async () => {
  [a, b] = await Promise.all([connectUser("Events A"), connectUser("Events B")]);
  await Promise.all([seedCompany(a.orgId), seedCompany(b.orgId)]);
  // A high threshold first, so order tests don't also cross it.
  await mcpAs(a.token).tool("update_company_settings", { sales_threshold: 1_000_000_000 });
});
afterAll(async () => {
  await deleteCompanies([a.orgId, b.orgId]);
});

describe("the extension", () => {
  it("is declared, and lists the two event types with poll and webhook delivery", async () => {
    const discover = (await callMcp("server/discover", {}, a.token)) as JsonRpcResponse & { result?: { capabilities?: { extensions?: Record<string, unknown> } } };
    const list = result(await call(a, "events/list", {})) as { events?: { name: string; delivery: string[] }[] };

    expect(discover.result?.capabilities?.extensions).toHaveProperty(["io.modelcontextprotocol/events"]);
    expect(list.events?.map((e) => [e.name, e.delivery])).toEqual([
      ["order.created", ["poll", "webhook"]],
      ["sales.threshold_reached", ["poll", "webhook"]],
    ]);
  });

  it("answers push, unknown events and bad arguments with the spec's errors", async () => {
    const [stream, unknown, badArgs] = await Promise.all([
      call(a, "events/stream", { name: "order.created", arguments: {}, cursor: null }),
      call(a, "events/poll", { name: "invoice.paid", arguments: {}, cursor: null }),
      call(a, "events/poll", { name: "order.created", arguments: { colour: "red" }, cursor: null }),
    ]);

    expect(stream.error).toMatchObject({ code: -32026, data: { feature: "deliveryMode", value: "push" } });
    expect(unknown.error).toMatchObject({ code: -32023, data: { kind: "event" } });
    expect(badArgs.error?.code).toBe(-32602);
  });
});

describe("poll", () => {
  it("starts from now, then returns a new order once, with a minimal payload", async () => {
    const start = result(await call(a, "events/poll", { name: "order.created", arguments: {}, cursor: null }));
    expect(start).toMatchObject({ events: [], hasMore: false, truncated: false, nextPollMs: 30_000 });

    const placed = await order(a, 3);
    const ref = placed.result?.structuredContent?.order_ref as string;
    const page = await until(async () => {
      const r = result(await call(a, "events/poll", { name: "order.created", arguments: {}, cursor: start.cursor }));
      return r.events?.length ? r : undefined;
    });
    const event = page.events![0]!;
    expect(event).toMatchObject({ eventId: `order.created:${ref}`, name: "order.created", data: { order_ref: ref, customer: "Lahore Mart", currency: "PKR" } });
    expect(Object.keys(event.data).sort()).toEqual(["currency", "customer", "order_date", "order_ref", "total"]); // no emails, no lines
    const after = result(await call(a, "events/poll", { name: "order.created", arguments: {}, cursor: page.cursor }));
    expect(after.events).toEqual([]);
  });

  it("filters by min_total, and B never sees A's events (B's cursors are B's own)", async () => {
    const [bStart, bigOnly] = await Promise.all([
      call(b, "events/poll", { name: "order.created", arguments: {}, cursor: null }),
      call(a, "events/poll", { name: "order.created", arguments: { min_total: 1_000_000 }, cursor: "e1.0" }),
    ]);
    const bAll = result(await call(b, "events/poll", { name: "order.created", arguments: {}, cursor: "e1.0" }));

    expect(result(bigOnly).events).toEqual([]);
    expect(result(bStart).cursor).toBe("e1.0");
    expect(bAll.events).toEqual([]);
    expect(text(await mcpAs(b.token).tool("list_recent_events"))).toContain("no events yet");
  });

  it("a duplicate delivery of the same order records one event", async () => {
    const placed = await order(a);
    const ref = placed.result?.structuredContent?.order_ref as string;
    const message: EventsMessage = { kind: "record", envelope: { orgId: a.orgId, userId: a.userId, requestId: "dup" }, orderRef: ref };
    await deliverDirect([message]);
    await deliverDirect([message]);
    const [row] = await asOwner((q) => q<{ n: number }>("SELECT count(*)::int AS n FROM events WHERE org_id = $1 AND event_id = $2", [a.orgId, `order.created:${ref}`]));

    expect(row?.n).toBe(1);
  });
});

describe("sales.threshold_reached", () => {
  it("fires once per month and threshold when the month crosses it", async () => {
    await mcpAs(a.token).tool("update_company_settings", { sales_threshold: 1 });
    const first = await order(a);
    const second = await order(a);
    for (const placed of [first, second]) {
      await deliverDirect([{ kind: "record", envelope: { orgId: a.orgId, userId: a.userId, requestId: "t" }, orderRef: placed.result?.structuredContent?.order_ref as string }]);
    }
    const crossings = await asOwner((q) => q<{ data: { threshold: number; month: string } }>(
      "SELECT data FROM events WHERE org_id = $1 AND name = 'sales.threshold_reached'", [a.orgId],
    ));

    expect(crossings).toHaveLength(1);
    expect(crossings[0]?.data.threshold).toBe(1);
    const recent = await mcpAs(a.token).tool("list_recent_events", { name: "sales.threshold_reached" });
    expect(text(recent)).toContain("sales.threshold_reached");
    await mcpAs(a.token).tool("update_company_settings", { sales_threshold: 1_000_000_000 });
  });
});

describe("webhooks", () => {
  it("refuses http, bad secrets, private hosts and endpoints that don't echo the challenge", async () => {
    refusing.add("https://hooks.test/refuses");
    const [http, badSecret, privateHost, noEcho] = await Promise.all([
      call(a, "events/subscribe", { name: "order.created", arguments: {}, delivery: { mode: "webhook", url: "http://hooks.test/a", secret: secret() } }),
      call(a, "events/subscribe", { name: "order.created", arguments: {}, delivery: { mode: "webhook", url: "https://hooks.test/a", secret: "hunter2" } }),
      call(a, "events/subscribe", { name: "order.created", arguments: {}, delivery: { mode: "webhook", url: "https://127.0.0.1/hook", secret: secret() } }),
      call(a, "events/subscribe", { name: "order.created", arguments: {}, delivery: { mode: "webhook", url: "https://hooks.test/refuses", secret: secret() } }),
    ]);

    expect(http.error?.code).toBe(-32602);
    expect(badSecret.error?.code).toBe(-32602);
    expect(privateHost.error?.code).toBe(-32602);
    expect(noEcho.error).toMatchObject({ code: -32027, data: { reason: "challenge_failed" } });
  });

  it("delivers A's order to A's subscription, signed, and nothing to B's", async () => {
    const aSecret = secret();
    const bSecret = secret();
    const subA = result(await call(a, "events/subscribe", { name: "order.created", arguments: {}, delivery: { mode: "webhook", url: "https://hooks.test/a", secret: aSecret }, ttlMs: 600_000 }));
    await call(b, "events/subscribe", { name: "order.created", arguments: {}, delivery: { mode: "webhook", url: "https://hooks.test/b", secret: bSecret } });
    expect(subA.id).toMatch(/^sub_[a-f0-9]{16}$/);
    expect(Date.parse(String(subA.refreshBefore)) - Date.now()).toBeLessThanOrEqual(600_000);

    deliveries = [];
    // An order written straight to the database (no queue message), so this test
    // drives the whole pipeline itself: record -> fan-out -> deliver.
    const ref = `EVT-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
    await asOwner(async (q) => {
      const [o] = await q<{ order_id: string }>(
        "INSERT INTO orders (org_id, order_ref, customer_id, order_date) VALUES ($1, $2, 1, current_date) RETURNING order_id", [a.orgId, ref],
      );
      await q("INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, $2, 1, 1, 2, 100)", [a.orgId, o!.order_id]);
    });
    const sent: EventsMessage[] = [];
    const send = vi.spyOn(env.EVENTS, "sendBatch").mockImplementation(async (batch) => {
      sent.push(...[...batch].map((m) => m.body as EventsMessage));
      return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } } as unknown as QueueSendBatchResponse;
    });
    await deliverDirect([{ kind: "record", envelope: { orgId: a.orgId, userId: a.userId, requestId: "wh" }, orderRef: ref }]);
    send.mockRestore();
    expect(sent.every((m) => m.kind === "deliver" && m.envelope.orgId === a.orgId)).toBe(true);
    await deliverDirect(sent);
    const got = await until(async () => deliveries.find((d) => d.url === "https://hooks.test/a" && d.body.includes(ref)));

    expect(got.headers["x-mcp-subscription-id"]).toBe(subA.id);
    expect(got.headers["webhook-id"]).toMatch(/^msg_/);
    expect(await signatureValid(got, aSecret)).toBe(true);
    expect(JSON.parse(got.body)).toMatchObject({ eventId: `order.created:${ref}`, name: "order.created", cursor: null });
    expect(deliveries.filter((d) => d.url === "https://hooks.test/b")).toEqual([]);
  });

  it("refreshing keeps the same id and reports delivery status; unsubscribing twice is NotFound", async () => {
    const s = secret();
    const first = result(await call(a, "events/subscribe", { name: "sales.threshold_reached", arguments: {}, delivery: { mode: "webhook", url: "https://hooks.test/refresh", secret: s } }));
    const again = result(await call(a, "events/subscribe", { name: "sales.threshold_reached", arguments: {}, delivery: { mode: "webhook", url: "https://hooks.test/refresh", secret: s } }));
    const gone = await call(a, "events/unsubscribe", { name: "sales.threshold_reached", arguments: {}, delivery: { url: "https://hooks.test/refresh" } });
    const goneAgain = await call(a, "events/unsubscribe", { name: "sales.threshold_reached", arguments: {}, delivery: { url: "https://hooks.test/refresh" } });

    expect(again.id).toBe(first.id);
    expect(again.deliveryStatus).toMatchObject({ active: true });
    expect(result(gone).resultType).toBe("complete");
    expect(goneAgain.error).toMatchObject({ code: -32023, data: { kind: "subscription" } });
  });

  it("a subscriber removed from the company gets a 'terminated' envelope and no event", async () => {
    const person = await connectUser("Events Leaver");
    await companyAdmin.addMember(a.orgId, person.userId, "member");
    const leaver = await reconnect(person, a.orgId);
    const s = secret();
    const sub = result(await call(leaver, "events/subscribe", { name: "order.created", arguments: {}, delivery: { mode: "webhook", url: "https://hooks.test/leaver", secret: s } }));
    await companyAdmin.remove(a.orgId, person.userId);
    deliveries = [];
    await deliverDirect([{
      kind: "deliver",
      envelope: { orgId: a.orgId, userId: person.userId, requestId: "gone" },
      subscriptionId: String(sub.id),
      webhookId: `msg_${crypto.randomUUID().replaceAll("-", "")}`,
      occurrence: { eventId: "order.created:X", name: "order.created", timestamp: new Date().toISOString(), data: { order_ref: "X" }, cursor: null },
    }]);
    const sent = deliveries.filter((d) => d.url === "https://hooks.test/leaver");

    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0]!.body)).toMatchObject({ type: "terminated", error: { code: -32024 } });
    expect(await signatureValid(sent[0]!, s)).toBe(true);
    await deleteCompanies([person.orgId]);
  });
});
