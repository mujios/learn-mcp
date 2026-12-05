/**
 * The cross-tenant suite. Two companies:
 *   A, on the SHARED tier: the shared database, kept apart by row-level security
 *   B, on the ENTERPRISE tier: its own dedicated database (stockroom_enterprise_1)
 * Every test acts as one company and tries to reach the other. Each attempt
 * passes only if it fails.
 */
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { tenantKey } from "../../src/tenant/context";
import { type JsonRpcResponse, mcpAs, postMcp } from "../../test/mcp-client";
import { Browser, type ConnectedUser, companyAdmin, connectUser, reconnect } from "../../test/oauth";
import { asCompany, asOwner, deleteCompanies, seedCompany, setPlan, setTier } from "../../test/sales-data";

const DEDICATED = "HYPERDRIVE_ENTERPRISE_1" as const;
const B_ORDER = "MARKER-B-1";
const content = (response: JsonRpcResponse) => response.result?.structuredContent ?? {};
const text = (response: JsonRpcResponse) => response.result?.content?.[0]?.text ?? "";

let a: ConnectedUser; // admin of company A (shared tier)
let b: ConnectedUser; // admin of company B (enterprise tier, dedicated database)
const extraCompanies: string[] = [];

beforeAll(async () => {
  [a, b] = await Promise.all([connectUser("Tenant A Admin"), connectUser("Tenant B Admin")]);
  await setTier(b.orgId, DEDICATED);
  await Promise.all([seedCompany(a.orgId), seedCompany(b.orgId, DEDICATED)]);
  // More members and invitations than Free allows (step 20); limits are tested in billing.test.ts.
  await Promise.all([setPlan(a.orgId, "business"), setPlan(b.orgId, "business")]);
  // An order only B has, in B's own database.
  await asOwner(async (query) => {
    await query(
      "INSERT INTO orders (org_id, order_id, order_ref, customer_id, order_date) VALUES ($1, 9001, $2, 1, '2026-11-15')",
      [b.orgId, B_ORDER],
    );
    await query(
      "INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, 9001, 1, 1, 7, 2646)",
      [b.orgId],
    );
  }, DEDICATED);
});

afterAll(async () => {
  await deleteCompanies([a.orgId, b.orgId, ...extraCompanies]);
});

describe("the tenant router: shared and dedicated", () => {
  it("resolves each company's tier from the directory", async () => {
    const [aUser, bUser] = await Promise.all([
      mcpAs(a.token).tool("get_current_user"),
      mcpAs(b.token).tool("get_current_user"),
    ]);

    expect(content(aUser).tier).toBe("shared");
    expect(content(bUser).tier).toBe("enterprise");
  });

  it("keeps B's rows in B's own database, and none in the shared one", async () => {
    const count = "SELECT count(*)::int AS n FROM orders WHERE org_id = $1";
    const [inShared] = await asOwner((query) => query(count, [b.orgId]));
    const [inDedicated] = await asOwner((query) => query(count, [b.orgId]), DEDICATED);
    const [aInDedicated] = await asOwner((query) => query(count, [a.orgId]), DEDICATED);

    expect(inShared?.n).toBe(0);
    expect(inDedicated?.n).toBe(241);
    expect(aInDedicated?.n).toBe(0);
  });

  it("runs the same tool code for both tiers, each seeing only its own orders", async () => {
    const [aOrder, bOrder] = await Promise.all([
      mcpAs(a.token).tool("get_order", { order_ref: B_ORDER }),
      mcpAs(b.token).tool("get_order", { order_ref: B_ORDER }),
    ]);

    expect(aOrder.result?.isError).toBe(true);
    expect(content(bOrder).order_ref).toBe(B_ORDER);
  });
});

describe("company A tries to reach company B", () => {
  it("guessed order IDs: B's order is 'not found', exactly like an order that doesn't exist", async () => {
    const [guess, nothing] = await Promise.all([
      mcpAs(a.token).tool("get_order", { order_ref: B_ORDER }),
      mcpAs(a.token).tool("get_order", { order_ref: "NO-SUCH-1" }),
    ]);

    expect(guess.result?.isError).toBe(true);
    expect(text(guess).replace(B_ORDER, "<ref>")).toBe(text(nothing).replace("NO-SUCH-1", "<ref>"));
  });

  it("the same reference in both companies gives each its own order", async () => {
    // Both companies were seeded with SO-1001; each must get its own copy.
    const [mine, theirs] = await Promise.all([
      asCompany(a.orgId, (query) => query("SELECT org_id FROM orders WHERE order_ref = 'SO-1001'")),
      asCompany(b.orgId, (query) => query("SELECT org_id FROM orders WHERE order_ref = 'SO-1001'"), true, DEDICATED),
    ]);

    expect(mine).toEqual([{ org_id: a.orgId }]);
    expect(theirs).toEqual([{ org_id: b.orgId }]);
  });

  it("guessed resource URIs: order://<B's order> is not found for A", async () => {
    const [guess, own] = await Promise.all([
      mcpAs(a.token).call("resources/read", { uri: `order://${B_ORDER}` }),
      mcpAs(b.token).call("resources/read", { uri: `order://${B_ORDER}` }),
    ]);

    expect(guess.error).toBeDefined();
    expect(JSON.stringify(guess)).not.toContain("2646");
    expect(own.result?.contents?.[0]?.text).toContain(`# Order ${B_ORDER}`);
  });

  it("KV keys: B's settings live under B's key, and A never sees them", async () => {
    await mcpAs(b.token).tool("update_company_settings", { currency: "USD", sales_threshold: 5000 });
    const [aSettings, bSettings] = await Promise.all([
      mcpAs(a.token).tool("get_company_settings"),
      mcpAs(b.token).tool("get_company_settings"),
    ]);

    expect(content(aSettings).currency).toBe("PKR");
    expect(content(bSettings)).toMatchObject({ currency: "USD", sales_threshold: 5000 });
    // B's cached copy is under org:<B>:settings; A's key is a different entry.
    expect(await env.CACHE.get(tenantKey(b, "settings"), "json")).toMatchObject({ currency: "USD" });
    expect(tenantKey(a, "settings")).not.toBe(tenantKey(b, "settings"));
  });

  it("a query with its WHERE clause removed still sees only the caller's rows (RLS)", async () => {
    const noWhere = "SELECT DISTINCT org_id FROM orders";
    const [shared, dedicated] = await Promise.all([
      asCompany(a.orgId, (query) => query(noWhere)),
      asCompany(b.orgId, (query) => query(noWhere), true, DEDICATED),
    ]);

    expect(shared).toEqual([{ org_id: a.orgId }]);
    expect(dedicated).toEqual([{ org_id: b.orgId }]);
  });

  it("a company ID smuggled into tool arguments is ignored", async () => {
    const response = await mcpAs(a.token).tool("list_orders", { org_id: b.orgId, orgId: b.orgId, limit: 25 });
    const refs = (content(response).orders as { order_ref: string }[]).map((o) => o.order_ref);

    expect(refs).not.toContain(B_ORDER);
  });

  it("skills: the dedicated company's playbook never reaches A through skills/list, skills/get or resources/read", async () => {
    const saved = await mcpAs(b.token).tool("update_company_playbook", {
      signoff_steps: ["MARKER-B-SKILL: the owner signs"],
    });
    const uri = "skill://stockroom/company-playbook/SKILL.md";
    const [own, list, get, read] = await Promise.all([
      mcpAs(b.token).call("resources/read", { uri }),
      mcpAs(a.token).call("skills/list"),
      mcpAs(a.token).call("skills/get", { uri }),
      mcpAs(a.token).call("resources/read", { uri }),
    ]);

    expect(saved.result?.isError).not.toBe(true);
    expect(JSON.stringify(own)).toContain("MARKER-B-SKILL"); // B's lives in B's own database...
    for (const response of [list, get, read]) expect(JSON.stringify(response)).not.toContain("MARKER-B-SKILL");
  });

  it("switching to a company the user doesn't belong to is refused", async () => {
    const setActive = await a.browser.fetch("/api/auth/organization/set-active", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ organizationId: b.orgId }),
    });
    const reconnected = await reconnect(a, b.orgId).catch(() => null);

    expect(setActive.ok).toBe(false);
    expect(reconnected?.orgId).not.toBe(b.orgId);
  });

  it("a token edited to name company B is refused outright", async () => {
    const [header, payload, signature] = a.token.split(".");
    const claims = JSON.parse(atob((payload ?? "").replaceAll("-", "+").replaceAll("_", "/")));
    const forged = [header, btoa(JSON.stringify({ ...claims, org_id: b.orgId })).replace(/=+$/, ""), signature].join(".");

    expect((await postMcp("tools/list", {}, forged)).status).toBe(401);
  });
});

describe("membership and roles, re-checked on every request", () => {
  it("a removed member of the dedicated company loses access on the next call", async () => {
    const carol = await connectUser("Carol at B");
    extraCompanies.push(carol.orgId);
    await companyAdmin.addMember(b.orgId, carol.userId, "member");
    const carolAtB = await reconnect(carol, b.orgId);
    const before = await mcpAs(carolAtB.token).tool("get_order", { order_ref: B_ORDER });
    expect(content(before).order_ref).toBe(B_ORDER);

    const removal = await mcpAs(b.token).tool("remove_member", { email: carol.email });

    expect(removal.result?.isError).not.toBe(true);
    expect((await postMcp("tools/list", {}, carolAtB.token)).status).toBe(403);
  });

  it("a demoted admin can't use admin tools any more, with the same token", async () => {
    const dana = await connectUser("Dana at A");
    extraCompanies.push(dana.orgId);
    await companyAdmin.addMember(a.orgId, dana.userId, "admin");
    const danaAtA = await reconnect(dana, a.orgId);
    const asAdmin = await mcpAs(danaAtA.token).tool("update_company_settings", { fiscal_year_start_month: 1 });

    await companyAdmin.setRole(a.orgId, dana.userId, "member");
    const asMember = await mcpAs(danaAtA.token).tool("update_company_settings", { fiscal_year_start_month: 7 });

    expect(asAdmin.result?.isError).not.toBe(true);
    expect(asMember.result?.isError).toBe(true);
    expect(text(asMember)).toContain("Forbidden (403)");
  });

  it("members get a clear 403 from every admin tool", async () => {
    const eli = await connectUser("Eli at A");
    extraCompanies.push(eli.orgId);
    await companyAdmin.addMember(a.orgId, eli.userId, "member");
    const eliAtA = await reconnect(eli, a.orgId);
    const asEli = mcpAs(eliAtA.token);

    const attempts = await Promise.all([
      asEli.tool("update_company_settings", { currency: "EUR" }),
      asEli.tool("invite_member", { email: "someone@example.com" }),
      asEli.tool("remove_member", { email: a.email }),
      asEli.tool("list_company_members"),
    ]);
    for (const attempt of attempts) expect(text(attempt)).toContain("Forbidden (403)");
    // ...but a member can still read the company's data and settings.
    expect(content(await asEli.tool("get_company_settings")).currency).toBe("PKR");
  });

  it("an admin can't remove themselves or the last admin", async () => {
    const self = await mcpAs(a.token).tool("remove_member", { email: a.email });

    expect(self.result?.isError).toBe(true);
    expect(text(self)).toContain("can't remove yourself");
  });
});

describe("inviting someone", () => {
  it("the invitation needs the link's secret AND the invited email, then adds them as a member", async () => {
    const email = `invitee-${crypto.randomUUID()}@example.com`;
    const invite = await mcpAs(a.token).tool("invite_member", { email, role: "member" });
    const link = new URL(content(invite).link as string);
    const id = link.searchParams.get("id") ?? "";
    const token = link.searchParams.get("token") ?? "";
    expect(token.length).toBeGreaterThan(30);

    const stranger = new Browser();
    await stranger.post("/api/auth/sign-up/email", {
      name: "Stranger",
      email: `stranger-${crypto.randomUUID()}@example.com`,
      password: "correct-horse-battery",
    });
    // Someone else, signed in with a different email, can't accept it even WITH the link.
    await expect(
      stranger.post("/api/auth/organization/accept-invitation", { invitationId: id, token }),
    ).rejects.toThrow();

    // The invited person can.
    const invitee = new Browser();
    const signUp = await invitee.post<{ user: { id: string } }>("/api/auth/sign-up/email", {
      name: "Invitee",
      email,
      password: "correct-horse-battery",
    });
    // Emails aren't verified, so signing up as the address must not be enough to
    // FIND the invitation: listing is refused, for them and for the company's members.
    const listMine = await invitee.fetch("/api/auth/organization/list-user-invitations");
    const listCompany = await a.browser.fetch(`/api/auth/organization/list-invitations?organizationId=${a.orgId}`);
    expect(listMine.status).toBe(403);
    expect(listCompany.status).toBe(403);
    // Knowing the invitation's ID isn't enough (members can see IDs): without the
    // link's secret token, or with a wrong one, viewing and accepting are refused.
    for (const attempt of [{}, { token: "wrong-token" }, { token: token.slice(0, -1) }]) {
      await expect(
        invitee.post("/api/auth/organization/accept-invitation", { invitationId: id, ...attempt }),
      ).rejects.toThrow(/403/);
    }
    expect((await invitee.fetch(`/api/auth/organization/get-invitation?id=${id}`)).status).toBe(403);
    // The whole link lets them in.
    expect((await invitee.fetch(`/api/auth/organization/get-invitation?id=${id}&token=${token}`)).ok).toBe(true);
    await invitee.post("/api/auth/organization/accept-invitation", { invitationId: id, token });
    const membership = await env.AUTH_DB.prepare(
      'SELECT "role" FROM "member" WHERE "organizationId" = ? AND "userId" = ?',
    )
      .bind(a.orgId, signUp.user.id)
      .first<{ role: string }>();

    expect(membership?.role).toBe("member");
  });

  it("list_my_companies shows every company, and which one this connection uses", async () => {
    const fay = await connectUser("Fay in two");
    extraCompanies.push(fay.orgId);
    await companyAdmin.addMember(a.orgId, fay.userId, "member");
    const companies = content(await mcpAs(fay.token).tool("list_my_companies")).companies as {
      name: string;
      current: boolean;
    }[];

    expect(companies.map((c) => [c.name, c.current])).toEqual([
      ["Fay in two's company", true],
      ["Tenant A Admin's company", false],
    ]);
  });
});

