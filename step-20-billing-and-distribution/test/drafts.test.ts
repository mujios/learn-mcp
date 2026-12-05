/**
 * Per-user state in Durable Objects: the UserState object itself (draft,
 * version-checked clear, alarm, rate limit), the draft tools over MCP, one
 * object per user PER COMPANY, and the write rate limit.
 */
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DRAFT_TTL_MS, type Draft, UserState } from "../src/state/user-state";
import { tenantObjectName } from "../src/tenant/context";
import { type JsonRpcResponse, mcpAs } from "./mcp-client";
import { type ConnectedUser, companyAdmin, connectUser, reconnect } from "./oauth";
import { deleteCompanies, seedCompany } from "./sales-data";

const content = (r: JsonRpcResponse) => r.result?.structuredContent ?? {};
const text = (r: JsonRpcResponse) => r.result?.content?.[0]?.text ?? "";
const fresh = () => env.USER_STATE.getByName(`test:${crypto.randomUUID()}`);

describe("the UserState object", () => {
  it("merges quantities for the same product and bumps the version on every change", async () => {
    const stub = fresh();
    await stub.updateDraft({ customer_email: "orders@lahoremart.pk", add: [{ product: "Basmati Rice 5kg", quantity: 2 }] });
    const update = await stub.updateDraft({ add: [{ product: "Basmati Rice 5kg", quantity: 3 }, { product: "Green Tea 100g", quantity: 1 }] });

    expect(update.ok && update.draft).toMatchObject({
      customer_email: "orders@lahoremart.pk",
      lines: [{ product: "Basmati Rice 5kg", quantity: 5 }, { product: "Green Tea 100g", quantity: 1 }],
      version: 2,
    });
  });

  it("refuses a change that breaks a limit, and keeps the draft as it was", async () => {
    const stub = fresh();
    await stub.updateDraft({ add: [{ product: "Basmati Rice 5kg", quantity: 9_999 }] });
    const tooMany = await stub.updateDraft({ add: [{ product: "Basmati Rice 5kg", quantity: 2 }] });

    expect(tooMany.ok).toBe(false);
    expect((await stub.getDraft())?.lines).toEqual([{ product: "Basmati Rice 5kg", quantity: 9_999 }]);
  });

  it("clears only the version it was told to: a line added meanwhile survives", async () => {
    const stub = fresh();
    const first = await stub.updateDraft({ add: [{ product: "Basmati Rice 5kg", quantity: 1 }] });
    await stub.updateDraft({ add: [{ product: "Green Tea 100g", quantity: 1 }] }); // version 2

    const stale = await stub.clearDraft(first.ok ? first.draft.version : 0);
    expect(stale.cleared).toBe(false);
    expect(await stub.getDraft()).not.toBeNull();
    expect((await stub.clearDraft(2)).cleared).toBe(true);
  });

  it("sets an alarm 24 hours ahead, and the alarm clears a draft left untouched that long", async () => {
    const stub = fresh();
    await stub.updateDraft({ add: [{ product: "Basmati Rice 5kg", quantity: 1 }] });
    const alarmAt = await runInDurableObject(stub, (_instance: UserState, state) => state.storage.getAlarm());
    expect(alarmAt).toBeGreaterThan(Date.now() + DRAFT_TTL_MS - 60_000);

    // Pretend the last change was 25 hours ago, then fire the alarm.
    await runInDurableObject(stub, (_instance: UserState, state) => {
      const draft = state.storage.kv.get<Draft>("draft")!;
      state.storage.kv.put("draft", { ...draft, updated_at: Date.now() - DRAFT_TTL_MS - 3_600_000 });
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await stub.getDraft()).toBeNull();
  });

  it("an alarm that finds a recently changed draft keeps it and re-arms", async () => {
    const stub = fresh();
    await stub.updateDraft({ add: [{ product: "Basmati Rice 5kg", quantity: 1 }] });
    await runDurableObjectAlarm(stub);

    expect(await stub.getDraft()).not.toBeNull();
    expect(await runInDurableObject(stub, (_i: UserState, state) => state.storage.getAlarm())).not.toBeNull();
  });

  it("counts calls in a sliding window, and says when to retry", async () => {
    const stub = fresh();
    const results = [];
    for (let i = 0; i < 4; i++) results.push(await stub.hit(3, 60_000));

    expect(results.slice(0, 3).every((r) => r.allowed)).toBe(true);
    expect(results[3]).toMatchObject({ allowed: false });
    expect(results[3]!.allowed === false && results[3]!.retryAfterSeconds).toBeGreaterThan(0);
  });

  it("is named from the verified company AND user: the same user in two companies gets two names", () => {
    expect(tenantObjectName({ orgId: "orgA", userId: "user1" })).toBe("org:orgA:user:user1");
    expect(tenantObjectName({ orgId: "orgA", userId: "user1" })).not.toBe(tenantObjectName({ orgId: "orgB", userId: "user1" }));
    expect(() => tenantObjectName({ orgId: "orgA:user:x", userId: "user1" })).toThrow();
  });
});

describe("draft order tools over MCP", () => {
  let rep: ConnectedUser;

  beforeAll(async () => {
    rep = await connectUser("Draft Rep");
    await seedCompany(rep.orgId);
  });
  afterAll(async () => {
    await deleteCompanies([rep.orgId]);
  });

  it("builds an order over several calls, shows it priced, and places it", async () => {
    const asRep = mcpAs(rep.token);
    await asRep.tool("add_to_draft", { customer_email: "Orders@LahoreMart.pk" });
    await asRep.tool("add_to_draft", { lines: [{ product: "basmati rice 5kg", quantity: 4 }] });
    await asRep.tool("add_to_draft", { lines: [{ product: "Green Tea 100g", quantity: 10 }, { product: "Basmati Rice 5kg", quantity: 1 }] });
    const view = content(await asRep.tool("view_draft"));

    expect(view).toMatchObject({ customer: "Lahore Mart", customer_email: "orders@lahoremart.pk" });
    expect(view.lines).toEqual([
      expect.objectContaining({ product: "Basmati Rice 5kg", quantity: 5 }),
      expect.objectContaining({ product: "Green Tea 100g", quantity: 10 }),
    ]);

    const placed = await asRep.tool("submit_draft");
    const ref = content(placed).order_ref as string;
    expect(placed.result?.isError).not.toBe(true);
    expect(content(placed)).toMatchObject({ total: view.total, draft_cleared: true });
    expect(content(await asRep.tool("get_order", { order_ref: ref })).total).toBe(view.total);
    expect(text(await asRep.tool("view_draft"))).toContain("empty");
  });

  it("refuses unknown products and customers, and changes nothing", async () => {
    const asRep = mcpAs(rep.token);
    await asRep.tool("clear_draft");
    const [product, customer] = await Promise.all([
      asRep.tool("add_to_draft", { lines: [{ product: "Unicorn Food", quantity: 1 }] }),
      asRep.tool("add_to_draft", { customer_email: "nobody@nowhere.example" }),
    ]);

    expect(text(product)).toContain("Not in");
    expect(text(customer)).toContain("isn't a customer");
    expect(text(await asRep.tool("view_draft"))).toContain("empty");
  });

  it("won't place a draft with no products or no customer", async () => {
    const asRep = mcpAs(rep.token);
    await asRep.tool("clear_draft");
    const empty = await asRep.tool("submit_draft");
    await asRep.tool("add_to_draft", { lines: [{ product: "Green Tea 100g", quantity: 1 }] });
    const noCustomer = await asRep.tool("submit_draft");

    expect(text(empty)).toContain("no products");
    expect(text(noCustomer)).toContain("no customer");
  });

  it("marks the tools correctly", async () => {
    const tools = ((await mcpAs(rep.token).call("tools/list")).result?.tools ?? []) as {
      name: string;
      annotations?: Record<string, boolean>;
    }[];
    const hint = (name: string) => tools.find((t) => t.name === name)?.annotations;

    expect(hint("view_draft")).toMatchObject({ readOnlyHint: true });
    expect(hint("add_to_draft")).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(hint("clear_draft")).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true });
    expect(hint("submit_draft")).toMatchObject({ readOnlyHint: false, idempotentHint: false });
  });
});

describe("one object per user per company", () => {
  let a: ConnectedUser;
  let b: ConnectedUser;
  let both: ConnectedUser; // the same person, connected to company B

  beforeAll(async () => {
    [a, b] = await Promise.all([connectUser("Two Companies A"), connectUser("Two Companies B")]);
    await Promise.all([seedCompany(a.orgId), seedCompany(b.orgId)]);
    // A's admin also joins B, then connects a second time choosing B: same user ID, two companies.
    await companyAdmin.addMember(b.orgId, a.userId, "member");
    both = await reconnect(a, b.orgId);
  });
  afterAll(async () => {
    await deleteCompanies([a.orgId, b.orgId]);
  });

  it("the same user ID in two companies has two separate drafts", async () => {
    expect(both.userId).toBe(a.userId);
    expect(both.orgId).toBe(b.orgId);
    await mcpAs(a.token).tool("add_to_draft", { lines: [{ product: "Basmati Rice 5kg", quantity: 7 }] });
    const inB = await mcpAs(both.token).tool("view_draft");
    const inA = await mcpAs(a.token).tool("view_draft");

    expect(text(inB)).toContain("empty");
    expect((content(inA).lines as { quantity: number }[])[0]?.quantity).toBe(7);
  });

  it("a user or company ID in the arguments is ignored: the object comes from the token", async () => {
    const response = await mcpAs(b.token).tool("view_draft", { org_id: a.orgId, user_id: a.userId });

    expect(JSON.stringify(response)).not.toContain('"quantity":7');
  });
});

describe("the write rate limit", () => {
  let busy: ConnectedUser;
  let other: ConnectedUser;

  beforeAll(async () => {
    [busy, other] = await Promise.all([connectUser("Busy Script"), connectUser("Someone Else")]);
  });
  afterAll(async () => {
    await deleteCompanies([busy.orgId, other.orgId]);
  });

  it("allows 20 writes a minute per user, then refuses with when to retry; reads and other users are unaffected", async () => {
    const asBusy = mcpAs(busy.token);
    const writes = [];
    for (let i = 0; i < 20; i++) writes.push(await asBusy.tool("clear_draft"));
    const refused = await asBusy.tool("clear_draft");
    const anotherWriteTool = await asBusy.tool("update_company_settings", { currency: "USD" });
    const read = await asBusy.tool("view_draft");
    const otherUser = await mcpAs(other.token).tool("clear_draft");

    // With no draft, clear_draft answers "nothing to throw away" (step 16): still a write that counts.
    expect(writes.every((w) => !text(w).startsWith("Rate limit"))).toBe(true);
    expect(refused.result?.isError).toBe(true);
    expect(text(refused)).toMatch(/Rate limit: at most 20 changes per user per minute.*Wait \d+ second/);
    expect(text(anotherWriteTool)).toContain("Rate limit");
    expect(read.result?.isError).not.toBe(true);
    expect(text(otherUser)).not.toMatch(/^Rate limit/);
  });
});
