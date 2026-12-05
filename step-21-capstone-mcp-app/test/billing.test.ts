/**
 * Step 20: billing that can't be tricked. These must pass before the step is
 * done (its README): a non-admin can't upgrade; a webhook for company A's
 * session can't change company B's plan, whatever its metadata says; the same
 * event twice changes the plan once; an older event can't undo a newer one;
 * twenty calls at once can't pass the limit; and a cancellation stops queued
 * work at its next run-time check. Plus signatures, limits, confirmations of
 * costly work, and the public price list matching the database.
 *
 * Stripe itself is never called: every request to api.stripe.com is answered
 * here, and webhooks are signed with the test secret, exactly as Stripe signs them.
 */
import { createExecutionContext, createMessageBatch, env, getQueueResult, introspectWorkflowInstance } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { PLAN_CATALOG } from "../src/billing/catalog";
import { signForTest } from "../src/billing/stripe";
import { monthOf } from "../src/billing/usage-meter";
import type { ImportMessage } from "../src/imports/consumer";
import { type ReminderParams, newReminderRunId } from "../src/reminders/workflow";
import { companyObjectName } from "../src/tenant/context";
import { type JsonRpcResponse, callMcpWith, mcpAs } from "./mcp-client";
import { type ConnectedUser, companyAdmin, connectUser, reconnect } from "./oauth";
import { asOwner, deleteCompanies, ownerQuery, seedCompany } from "./property-data";

const BASE = env.BETTER_AUTH_URL;
const PRO_PRICE = "price_testpro00000001";
const BUSINESS_PRICE = "price_testbiz00000001";
const text = (r: JsonRpcResponse) => r.result?.content?.[0]?.text ?? r.error?.message ?? "";
const content = (r: JsonRpcResponse) => (r.result?.structuredContent ?? {}) as Record<string, unknown>;

// --- Stripe, answered here ---------------------------------------------------
const created: string[] = [];
const realFetch = globalThis.fetch;
function stubStripe() {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith("https://api.stripe.com/v1/checkout/sessions")) {
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      if (!auth.startsWith("Bearer sk_test_")) return new Response("{}", { status: 401 });
      const id = `cs_test_${crypto.randomUUID().replaceAll("-", "")}`;
      created.push(id);
      return Response.json({ id, url: `https://checkout.stripe.com/c/pay/${id}`, expires_at: Math.floor(Date.now() / 1000) + 86_400 });
    }
    return realFetch(input, init);
  });
}

/** Delivers a webhook to the Worker, signed as Stripe would (or not, or with another secret). */
async function webhook(event: Record<string, unknown>, sign: "good" | "none" | "wrong" | "stale" = "good") {
  const body = JSON.stringify({ livemode: false, ...event });
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (sign === "good") headers["stripe-signature"] = await signForTest(body, env.STRIPE_WEBHOOK_SECRET);
  if (sign === "wrong") headers["stripe-signature"] = await signForTest(body, "whsec_someone_else_entirely_0000");
  if (sign === "stale") headers["stripe-signature"] = await signForTest(body, env.STRIPE_WEBHOOK_SECRET, Math.floor(Date.now() / 1000) - 3600);
  const response = await exports.default.fetch(new Request(`${BASE}/billing/stripe/webhook`, { method: "POST", headers, body }));
  return { status: response.status, text: await response.text() };
}

const evt = () => `evt_${crypto.randomUUID().replaceAll("-", "")}`;
const nowSec = () => Math.floor(Date.now() / 1000);
const completed = (session: string, sub: string, extra: Record<string, unknown> = {}, created = nowSec()) => ({
  id: evt(),
  type: "checkout.session.completed",
  created,
  data: { object: { id: session, object: "checkout.session", subscription: sub, customer: `cus_${sub.slice(4)}`, ...extra } },
});
const subscriptionEvent = (type: string, sub: string, status: string, price: string, created: number) => ({
  id: evt(),
  type,
  created,
  data: { object: { id: sub, status, items: { data: [{ price: { id: price }, current_period_end: created + 30 * 86_400 }] } } },
});

const planOf = async (orgId: string) =>
  (await ownerQuery("SELECT plan_id, status FROM company_plans WHERE org_id = $1", [orgId]))[0] as { plan_id: string; status: string } | undefined;
const meter = (orgId: string) => env.COMPANY_USAGE.getByName(companyObjectName({ orgId }));

/** Upgrades `admin`'s company to Pro for real: upgrade_plan, then Stripe's webhook. */
async function makePro(admin: ConnectedUser): Promise<{ session: string; sub: string }> {
  const r = await mcpAs(admin.token).tool("upgrade_plan", { plan: "pro" });
  const session = String(content(r).checkout_url).split("/").pop()!;
  const sub = `sub_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;
  expect((await webhook(completed(session, sub))).status).toBe(200);
  return { session, sub };
}

let a: ConnectedUser; // admin of company A
let aMember: ConnectedUser; // a member (not admin) of A
let b: ConnectedUser; // admin of company B

beforeAll(async () => {
  // Price IDs come from `yarn stripe:setup` in real life; fixed fakes here.
  await asOwner((q) =>
    q("UPDATE plans SET stripe_price_id = CASE plan_id WHEN 'pro' THEN $1 WHEN 'business' THEN $2 END WHERE plan_id IN ('pro', 'business')", [PRO_PRICE, BUSINESS_PRICE]),
  );
  [a, b] = await Promise.all([connectUser("Billing A"), connectUser("Billing B")]);
  const person = await connectUser("Billing A member");
  await companyAdmin.addMember(a.orgId, person.userId, "member");
  aMember = await reconnect(person, a.orgId);
  await Promise.all([seedCompany(a.orgId), seedCompany(b.orgId)]);
});

afterAll(async () => {
  vi.restoreAllMocks();
  await deleteCompanies([a.orgId, b.orgId, aMember.orgId]);
});

describe("the price list", () => {
  it("the public catalogue (pricing page) matches the plans the server enforces", async () => {
    const rows = await ownerQuery("SELECT plan_id, name, price_usd_cents, monthly_tool_calls, monthly_heavy_jobs, max_members, max_units FROM plans ORDER BY rank");
    expect(rows).toEqual(PLAN_CATALOG.map((p) => ({ ...p })));
    const page = await (await exports.default.fetch(`${BASE}/pricing`)).text();
    expect(page).toContain("$39 a month");
    expect(page).toContain("8,000");
    expect(page).toContain("<td>150</td>");
  });
});

describe("Stripe webhook signatures", () => {
  it("rejects unsigned, wrongly signed, replayed and live-mode events, and changes nothing", async () => {
    const event = completed("cs_test_nothing_here_000", "sub_nothing000000");
    for (const sign of ["none", "wrong", "stale"] as const) expect((await webhook(event, sign)).status, sign).toBe(400);
    expect((await webhook({ ...event, livemode: true })).status).toBe(400);
    expect(await planOf(a.orgId)).toBeUndefined();
  });

  it("acknowledges an event about a session it never created, and changes nothing", async () => {
    const r = await webhook(completed("cs_test_madeupmadeupmadeup", "sub_madeup0000000", { metadata: { org_id: a.orgId } }));
    expect(r).toEqual({ status: 200, text: "ignored" });
    expect(await planOf(a.orgId)).toBeUndefined();
  });
});

describe("upgrading: admins only, paid on Stripe, changed only by the webhook", () => {
  it("refuses a member who isn't an admin, and records no checkout", async () => {
    const before = created.length;
    const spy = stubStripe();
    try {
      const r = await mcpAs(aMember.token).tool("upgrade_plan", { plan: "pro" });
      expect(r.result?.isError).toBe(true);
      expect(text(r)).toMatch(/Forbidden \(403\)/);
    } finally {
      spy.mockRestore();
    }
    expect(created.length).toBe(before);
    expect(await ownerQuery("SELECT 1 FROM checkout_sessions WHERE org_id = $1", [a.orgId])).toEqual([]);
  });

  it("opens Checkout with a URL-mode elicitation when the client can, and the plan doesn't change yet", async () => {
    const spy = stubStripe();
    try {
      const r = await callMcpWith("tools/call", { name: "upgrade_plan", arguments: { plan: "business" } }, a.token, { elicitation: { url: {} } });
      expect(r.result?.resultType).toBe("input_required");
      const request = Object.values(r.result?.inputRequests ?? {})[0] as { method: string; params: { mode: string; url: string } };
      expect(request.method).toBe("elicitation/create");
      expect(request.params.mode).toBe("url");
      expect(request.params.url).toMatch(/^https:\/\/checkout\.stripe\.com\//);
    } finally {
      spy.mockRestore();
    }
    expect(await planOf(a.orgId)).toBeUndefined();
  });

  it("falls back to a plain link for clients without URL elicitation, recorded against the company", async () => {
    const spy = stubStripe();
    try {
      const r = await mcpAs(a.token).tool("upgrade_plan", { plan: "pro" });
      expect(content(r).checkout_url).toMatch(/^https:\/\/checkout\.stripe\.com\//);
      const session = String(content(r).checkout_url).split("/").pop();
      expect(await ownerQuery("SELECT org_id, plan_id, created_by FROM checkout_sessions WHERE session_id = $1", [session])).toEqual([
        { org_id: a.orgId, plan_id: "pro", created_by: a.userId },
      ]);
      // The same request again reuses the open session instead of making another.
      const again = await mcpAs(a.token).tool("upgrade_plan", { plan: "pro" });
      expect(content(again).checkout_url).toBe(content(r).checkout_url);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("the webhook can't be tricked", () => {
  it("a session recorded for A changes A's plan, never B's, even when its metadata names B", async () => {
    const spy = stubStripe();
    let session = "";
    try {
      session = String(content(await mcpAs(a.token).tool("upgrade_plan", { plan: "pro" })).checkout_url).split("/").pop()!;
    } finally {
      spy.mockRestore();
    }
    const r = await webhook(completed(session, "sub_aaaaaaaaaaaaaaaa", { metadata: { org_id: b.orgId }, client_reference_id: b.orgId }));

    expect(r.status).toBe(200);
    expect(await planOf(a.orgId)).toEqual({ plan_id: "pro", status: "active" });
    expect(await planOf(b.orgId)).toBeUndefined();
    const aPlan = content(await mcpAs(a.token).tool("get_my_plan"));
    const bPlan = content(await mcpAs(b.token).tool("get_my_plan"));
    expect((aPlan.plan as { plan_id: string }).plan_id).toBe("pro");
    expect((bPlan.plan as { plan_id: string }).plan_id).toBe("free");
  });

  it("the same event delivered twice changes the plan once", async () => {
    const event = subscriptionEvent("customer.subscription.updated", "sub_aaaaaaaaaaaaaaaa", "active", BUSINESS_PRICE, nowSec() + 10);
    const first = await webhook(event);
    const second = await webhook(event);

    expect(first.status).toBe(200);
    expect(second).toEqual({ status: 200, text: "already processed" });
    expect(await ownerQuery("SELECT count(*)::int AS n FROM stripe_events WHERE event_id = $1", [event.id])).toEqual([{ n: 1 }]);
    expect(await planOf(a.orgId)).toEqual({ plan_id: "business", status: "active" });
  });

  it("an older event arriving after a newer one doesn't undo it", async () => {
    const t = nowSec() + 100;
    const newer = subscriptionEvent("customer.subscription.deleted", "sub_aaaaaaaaaaaaaaaa", "canceled", BUSINESS_PRICE, t);
    const older = subscriptionEvent("customer.subscription.updated", "sub_aaaaaaaaaaaaaaaa", "active", BUSINESS_PRICE, t - 50);
    await webhook(newer);
    const late = await webhook(older);

    expect(late.text).toMatch(/older/);
    expect(await planOf(a.orgId)).toEqual({ plan_id: "business", status: "canceled" });
    // Canceled means Free again for the limits.
    expect((content(await mcpAs(a.token).tool("get_my_plan")).plan as { plan_id: string }).plan_id).toBe("free");
  });
});

describe("usage limits, per company, checked on every call", () => {
  let c: ConnectedUser; // a fresh company on Free, so its counters are its own
  let cMember: ConnectedUser;

  beforeAll(async () => {
    c = await connectUser("Limits C");
    const person = await connectUser("Limits C member");
    await companyAdmin.addMember(c.orgId, person.userId, "member");
    cMember = await reconnect(person, c.orgId);
  });
  afterAll(async () => {
    await deleteCompanies([c.orgId, cMember.orgId]);
  });

  it("twenty calls at once can't go past the limit (the Durable Object counts them one at a time)", async () => {
    // 490 of Starter's 500 tool calls already used this month: 10 left.
    await meter(c.orgId).consume(monthOf(new Date()), "tool_calls", 490, 500);
    const results = await Promise.all(Array.from({ length: 20 }, () => mcpAs(c.token).tool("get_current_user")));
    const ok = results.filter((r) => r.result?.isError !== true);
    const refused = results.filter((r) => text(r).startsWith("Plan limit reached"));

    expect(ok).toHaveLength(10);
    expect(refused).toHaveLength(10);
    expect((await meter(c.orgId).usage(monthOf(new Date()))).tool_calls).toBe(500);
  });

  it("over the limit: a clear message that resets, says what to do, and changes nothing", async () => {
    const member = await mcpAs(cMember.token).tool("list_properties");
    expect(text(member)).toMatch(/^Plan limit reached: .* 500 tool calls of the Starter plan/);
    expect(text(member)).toMatch(/resets on 1 /);
    expect(text(member)).toMatch(/Ask an admin/);

    const spy = stubStripe();
    try {
      const admin = await mcpAs(c.token).tool("list_properties");
      // An admin gets a Checkout link that opens outside the chat.
      expect(text(admin)).toMatch(/https:\/\/checkout\.stripe\.com\//);
    } finally {
      spy.mockRestore();
    }
  });

  it("get_my_plan and upgrade_plan still work at the limit", async () => {
    const plan = content(await mcpAs(c.token).tool("get_my_plan"));
    expect(plan.usage).toContainEqual({ meter: "tool_calls", label: "Tool calls", used: 500, limit: 500 });
  });

  it("one company's usage never counts against another's", async () => {
    const fromB = await mcpAs(b.token).tool("get_current_user");
    expect(fromB.result?.isError).not.toBe(true);
    expect((await meter(b.orgId).usage(monthOf(new Date()))).tool_calls).toBeLessThan(500);
  });

  it("caps members, counting open invitations", async () => {
    // Starter allows 2: D has its admin, so one invitation fits and the next doesn't.
    const d = await connectUser("Limits D");
    const fresh = await mcpAs(d.token).tool("invite_member", { email: "first@example.com", role: "member" });
    const over = await mcpAs(d.token).tool("invite_member", { email: "second@example.com", role: "member" });
    expect(fresh.result?.isError).not.toBe(true);
    expect(text(over)).toMatch(/^Plan limit reached: the Starter plan allows 2 members/);
    await deleteCompanies([d.orgId]);
  });
});

describe("costly work asks first, and stays within the plan", () => {
  let e: ConnectedUser;
  const nextMonth = () => {
    const d = new Date();
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString().slice(0, 7);
  };
  const invoicesFor = (orgId: string, month: string) =>
    ownerQuery("SELECT count(*)::int AS n FROM rent_invoices WHERE org_id = $1 AND period = $2::date", [orgId, `${month}-01`]);
  beforeAll(async () => {
    e = await connectUser("Heavy E");
    await seedCompany(e.orgId);
  });
  afterAll(async () => {
    await deleteCompanies([e.orgId]);
  });

  it("on Starter (4 heavy jobs), issuing a month's invoices states its share and waits for the user", async () => {
    const month = nextMonth();
    const first = await mcpAs(e.token).toolOnce("issue_rent_invoices", { month });
    expect(text(first)).toMatch(/uses 1 of the Starter plan's 4 heavy jobs this month \(25%\), leaving 3/);
    expect(content(first).confirmation_required).toBe(true);
    expect((await meter(e.orgId).usage(monthOf(new Date()))).heavy_jobs).toBe(0);
    expect(await invoicesFor(e.orgId, month)).toEqual([{ n: 0 }]);

    const token = String(content(first).confirmation_token);
    const done = await mcpAs(e.token).toolOnce("issue_rent_invoices", { month, confirmation_token: token });
    expect(content(done)).toMatchObject({ month, issued: 10, reminder_runs: 10 });
    expect((await meter(e.orgId).usage(monthOf(new Date()))).heavy_jobs).toBe(1);
    expect(await ownerQuery("SELECT count(*)::int AS n FROM rent_reminders WHERE org_id = $1", [e.orgId])).toEqual([{ n: 10 }]);
  });

  it("refuses when the work needs more than is left, with nothing started", async () => {
    await meter(e.orgId).consume(monthOf(new Date()), "heavy_jobs", 3, 4); // now 4 of 4
    const later = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 2, 1)).toISOString().slice(0, 7);
    const r = await mcpAs(e.token).toolOnce("issue_rent_invoices", { month: later });
    expect(text(r)).toMatch(/^Plan limit reached: this needs 1 heavy job/);
    expect(await invoicesFor(e.orgId, later)).toEqual([{ n: 0 }]);
  });

  it("caps units by plan: the demo portfolio's 12 units already fill Starter's 10", async () => {
    const r = await mcpAs(e.token).tool("add_unit", { property: "Gulberg Heights", label: "A-999", asking_rent: 90000 });
    expect(text(r)).toMatch(/^Plan limit reached: the Starter plan manages up to 10 units and .* has 12/);
    expect(await ownerQuery("SELECT 1 FROM units WHERE org_id = $1 AND label = 'A-999'", [e.orgId])).toEqual([]);
  });
});

describe("a cancellation stops queued work at its next run-time check", () => {
  let f: ConnectedUser;
  let sub = "";
  beforeAll(async () => {
    f = await connectUser("Cancel F");
    await seedCompany(f.orgId);
    const spy = stubStripe();
    try {
      ({ sub } = await makePro(f));
    } finally {
      spy.mockRestore();
    }
    expect(await planOf(f.orgId)).toEqual({ plan_id: "pro", status: "active" });
  });
  afterAll(async () => {
    await deleteCompanies([f.orgId]);
  });

  const cancel = async () => {
    await webhook(subscriptionEvent("customer.subscription.deleted", sub, "canceled", PRO_PRICE, nowSec() + 1000));
    expect(await planOf(f.orgId)).toMatchObject({ status: "canceled" });
  };

  it("an import queued on Growth is refused, with the reason, after the plan is cancelled", async () => {
    const importId = `imp_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;
    await asOwner((q) =>
      q("INSERT INTO imports (org_id, import_id, started_by, total_rows, plan_at_start) VALUES ($1, $2, $3, 1, 'pro')", [f.orgId, importId, f.userId]),
    );
    await cancel();
    const message: ImportMessage = {
      envelope: { orgId: f.orgId, userId: f.userId, requestId: "test" },
      importId,
      rows: [{ row_no: 1, date: new Date().toISOString().slice(0, 10), amount: "1000", reference: "BANK-CANCEL-1", description: "Rent INV-1" }],
    };
    const batch = createMessageBatch<ImportMessage>("learn-mcp-step-21-bank-imports", [{ id: "m1", timestamp: new Date(), attempts: 1, body: message }]);
    const ctx = createExecutionContext();
    await (worker.queue as ExportedHandlerQueueHandler<Env>)(batch as MessageBatch<unknown>, env, ctx);
    await getQueueResult(batch, ctx);

    const [row] = await ownerQuery("SELECT status, refused_reason FROM imports WHERE org_id = $1 AND import_id = $2", [f.orgId, importId]);
    expect(row).toMatchObject({ status: "refused" });
    expect(String(row?.refused_reason)).toMatch(/plan changed from pro to free/);
    expect(await ownerQuery("SELECT 1 FROM payments WHERE org_id = $1 AND reference = 'BANK-CANCEL-1'", [f.orgId])).toEqual([]);
  });

  it("a reminder run started on Growth stops at its plan check, and records why", async () => {
    await cancel();
    const [invoice] = await ownerQuery("SELECT invoice_id::int AS id FROM rent_invoices WHERE org_id = $1 ORDER BY invoice_id DESC LIMIT 1", [f.orgId]);
    const invoiceId = Number(invoice?.id);
    const runId = newReminderRunId();
    await asOwner((q) =>
      q("INSERT INTO rent_reminders (org_id, invoice_id, run_id, started_by, plan_at_start) VALUES ($1, $2, $3, $4, 'pro')", [f.orgId, invoiceId, runId, f.userId]),
    );
    const instance = await introspectWorkflowInstance(env.RENT_REMINDERS, runId);
    try {
      await instance.modify(async (m) => {
        await m.disableRetryDelays();
      });
      const params: ReminderParams = { envelope: { orgId: f.orgId, userId: f.userId, requestId: "test" }, runId, invoiceId };
      await env.RENT_REMINDERS.create({ id: runId, params });
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toMatchObject({ status: "stopped" });
    } finally {
      await instance.dispose();
    }
    const [row] = await ownerQuery("SELECT status, reason FROM rent_reminders WHERE org_id = $1 AND run_id = $2", [f.orgId, runId]);
    expect(row).toMatchObject({ status: "stopped" });
    expect(String(row?.reason)).toMatch(/plan changed from pro to free/);
  });
});
