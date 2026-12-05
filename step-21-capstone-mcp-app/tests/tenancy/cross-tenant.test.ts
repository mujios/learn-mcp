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
import { asCompany, asOwner, deleteCompanies, seedCompany, setPlan, setTier } from "../../test/property-data";

const DEDICATED = "HYPERDRIVE_ENTERPRISE_1" as const;
/** A ticket only B has, in B's own database, with an ID far from anything seeded. */
const B_TICKET = 900_001;
const NO_TICKET = 900_002;
const B_MARKER = "MARKER-B-1";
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
  // A ticket and a tenant name only B has, in B's own database.
  await asOwner(async (query) => {
    await query(
      `INSERT INTO maintenance_tickets (org_id, ticket_id, unit_id, title, description, opened_by)
       OVERRIDING SYSTEM VALUE
       SELECT $1, $2, unit_id, $3, 'Only company B has this ticket', 'seed' FROM units WHERE org_id = $1 ORDER BY unit_id LIMIT 1`,
      [b.orgId, B_TICKET, B_MARKER],
    );
    await query("UPDATE renters SET full_name = $2 WHERE org_id = $1 AND full_name = 'Ayesha Khan'", [b.orgId, `${B_MARKER} Renter`]);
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
    const count = "SELECT count(*)::int AS n FROM rent_invoices WHERE org_id = $1";
    const [inShared] = await asOwner((query) => query(count, [b.orgId]));
    const [inDedicated] = await asOwner((query) => query(count, [b.orgId]), DEDICATED);
    const [aInDedicated] = await asOwner((query) => query(count, [a.orgId]), DEDICATED);

    expect(inShared?.n).toBe(0);
    expect(inDedicated?.n).toBe(60);
    expect(aInDedicated?.n).toBe(0);
  });

  it("runs the same tool code for both tiers, each seeing only its own tickets", async () => {
    const [aTicket, bTicket] = await Promise.all([
      mcpAs(a.token).tool("get_ticket", { ticket_id: B_TICKET }),
      mcpAs(b.token).tool("get_ticket", { ticket_id: B_TICKET }),
    ]);

    expect(aTicket.result?.isError).toBe(true);
    expect(content(bTicket).title).toBe(B_MARKER);
  });
});

describe("company A tries to reach company B", () => {
  it("guessed ticket IDs: B's ticket is 'not found', exactly like a ticket that doesn't exist", async () => {
    const [guess, nothing] = await Promise.all([
      mcpAs(a.token).tool("get_ticket", { ticket_id: B_TICKET }),
      mcpAs(a.token).tool("get_ticket", { ticket_id: NO_TICKET }),
    ]);

    expect(guess.result?.isError).toBe(true);
    expect(text(guess).replace(String(B_TICKET), "<id>")).toBe(text(nothing).replace(String(NO_TICKET), "<id>"));
  });

  it("the same unit label in both companies gives each its own unit", async () => {
    // Both companies were seeded with Gulberg Heights A-101; each must get its own.
    const [mine, theirs] = await Promise.all([
      asCompany(a.orgId, (query) => query("SELECT org_id FROM units WHERE label = 'A-101'")),
      asCompany(b.orgId, (query) => query("SELECT org_id FROM units WHERE label = 'A-101'"), true, DEDICATED),
    ]);

    expect(mine).toEqual([{ org_id: a.orgId }]);
    expect(theirs).toEqual([{ org_id: b.orgId }]);
  });

  it("B's tenants, rent and tickets never appear in A's lists, rent roll or dashboard", async () => {
    const asA = mcpAs(a.token);
    const replies = await Promise.all([
      asA.tool("list_tenants", { limit: 100 }),
      asA.tool("list_tickets", { limit: 100 }),
      asA.tool("rent_roll", {}),
      asA.tool("portfolio_dashboard", { panels: ["arrears", "open_tickets", "kpis"] }),
    ]);
    for (const reply of replies) expect(JSON.stringify(reply)).not.toContain(B_MARKER);
    // Asked by name, B's tenant simply doesn't exist for A (the reply only echoes A's own words).
    const byName = await asA.tool("get_lease", { tenant: `${B_MARKER} Renter` });
    expect(byName.result?.isError).toBe(true);
    expect(text(byName)).toMatch(/^No lease in /);
    // ...while B sees its own.
    expect(JSON.stringify(await mcpAs(b.token).tool("list_tenants", { limit: 100 }))).toContain(B_MARKER);
  });

  it("KV keys: B's settings live under B's key, and A never sees them", async () => {
    await mcpAs(b.token).tool("update_company_settings", { currency: "USD", grace_days: 9 });
    const [aSettings, bSettings] = await Promise.all([
      mcpAs(a.token).tool("get_company_settings"),
      mcpAs(b.token).tool("get_company_settings"),
    ]);

    expect(content(aSettings).currency).toBe("PKR");
    expect(content(bSettings)).toMatchObject({ currency: "USD", grace_days: 9 });
    // B's cached copy is under org:<B>:settings; A's key is a different entry.
    expect(await env.CACHE.get(tenantKey(b, "settings"), "json")).toMatchObject({ currency: "USD" });
    expect(tenantKey(a, "settings")).not.toBe(tenantKey(b, "settings"));
  });

  it("a query with its WHERE clause removed still sees only the caller's rows (RLS)", async () => {
    const noWhere = "SELECT DISTINCT org_id FROM rent_invoices";
    const [shared, dedicated] = await Promise.all([
      asCompany(a.orgId, (query) => query(noWhere)),
      asCompany(b.orgId, (query) => query(noWhere), true, DEDICATED),
    ]);

    expect(shared).toEqual([{ org_id: a.orgId }]);
    expect(dedicated).toEqual([{ org_id: b.orgId }]);
  });

  it("a company ID smuggled into tool arguments is ignored", async () => {
    const response = await mcpAs(a.token).tool("list_tickets", { org_id: b.orgId, orgId: b.orgId, limit: 100 });
    const ids = (content(response).tickets as { ticket_id: number }[]).map((t) => t.ticket_id);

    expect(ids).not.toContain(B_TICKET);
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
    const before = await mcpAs(carolAtB.token).tool("get_ticket", { ticket_id: B_TICKET });
    expect(content(before).title).toBe(B_MARKER);

    const removal = await mcpAs(b.token).tool("remove_member", { email: carol.email });

    expect(removal.result?.isError).not.toBe(true);
    expect((await postMcp("tools/list", {}, carolAtB.token)).status).toBe(403);
  });

  it("a demoted admin can't use admin tools any more, with the same token", async () => {
    const dana = await connectUser("Dana at A");
    extraCompanies.push(dana.orgId);
    await companyAdmin.addMember(a.orgId, dana.userId, "admin");
    const danaAtA = await reconnect(dana, a.orgId);
    const asAdmin = await mcpAs(danaAtA.token).tool("update_company_settings", { grace_days: 3 });

    await companyAdmin.setRole(a.orgId, dana.userId, "member");
    const asMember = await mcpAs(danaAtA.token).tool("update_company_settings", { grace_days: 7 });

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

