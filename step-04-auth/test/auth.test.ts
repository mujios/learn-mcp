import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { mcpAs, postMcp } from "./mcp-client";
import { type ConnectedUser, companyAdmin, connectUser, decodeClaims, reconnect } from "./oauth";

const BASE = env.BETTER_AUTH_URL;

type Note = { id: string; title: string };

async function createNote(user: ConnectedUser, title: string): Promise<Note> {
  const response = await mcpAs(user.token).tool("create_note", { title, body: `Body of ${title}` });
  return response.result?.structuredContent as Note;
}

async function listTitles(user: ConnectedUser): Promise<string[]> {
  const response = await mcpAs(user.token).tool("list_notes");
  return ((response.result?.structuredContent?.notes ?? []) as Note[]).map((note) => note.title);
}

describe("discovery and token checks", () => {
  it("answers /mcp without a token with 401 and the protected-resource metadata URL", async () => {
    const response = await postMcp("tools/list", {});

    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain(
      `resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`,
    );
  });

  it("publishes protected-resource metadata naming /mcp and its authorization server", async () => {
    const response = await exports.default.fetch(`${BASE}/.well-known/oauth-protected-resource/mcp`);
    const metadata = await response.json<{ resource: string; authorization_servers: string[] }>();

    expect(metadata.resource).toBe(`${BASE}/mcp`);
    expect(metadata.authorization_servers).toEqual([`${BASE}/api/auth`]);
  });

  it("rejects a garbage token and a token whose claims were tampered with", async () => {
    const user = await connectUser("Tamper");
    const [header, payload, signature] = user.token.split(".");
    const forgedClaims = { ...decodeClaims(user.token), org_id: "someone-elses-company" };
    const forged = [header, btoa(JSON.stringify(forgedClaims)).replace(/=+$/, ""), signature].join(".");

    expect((await postMcp("tools/list", {}, "not-a-token")).status).toBe(401);
    expect((await postMcp("tools/list", {}, forged)).status).toBe(401);
    expect(payload).toBeDefined();
  });

  it("issues tokens bound to /mcp that carry the chosen company", async () => {
    const user = await connectUser("Claims");
    const claims = decodeClaims(user.token);

    expect([claims.aud].flat()).toContain(`${BASE}/mcp`);
    expect(claims.org_id).toBe(user.orgId);
  });
});

describe("tenant isolation: notes are private to one user in one company", () => {
  let alice: ConnectedUser;
  let bob: ConnectedUser;
  let aliceNote: Note;

  beforeAll(async () => {
    [alice, bob] = await Promise.all([connectUser("Alice"), connectUser("Bob")]);
    aliceNote = await createNote(alice, "Alice's secret note");
  });

  it("gives every new user their own company, as its admin", async () => {
    const whoami = await mcpAs(alice.token).tool("get_current_user");

    expect(alice.orgId).not.toBe(bob.orgId);
    expect(whoami.result?.structuredContent).toEqual({ company: "Alice's company", role: "admin" });
  });

  it("never shows another company's user my notes: list, get, resource or delete", async () => {
    const asBob = mcpAs(bob.token);

    expect(await listTitles(bob)).not.toContain("Alice's secret note");
    expect((await asBob.tool("get_note", { id: aliceNote.id })).result?.isError).toBe(true);
    expect((await asBob.call("resources/read", { uri: `note://${aliceNote.id}` })).error).toBeDefined();
    expect((await asBob.tool("delete_note", { id: aliceNote.id })).result?.isError).toBe(true);
    // ...and Alice's note survived Bob's delete attempt.
    expect(await listTitles(alice)).toContain("Alice's secret note");
  });

  it("keeps notes private between two people in the same company", async () => {
    const carol = await connectUser("Carol");
    await companyAdmin.addMember(alice.orgId, carol.userId, "member");
    const carolAtAlice = await reconnect(carol, alice.orgId);

    expect(carolAtAlice.orgId).toBe(alice.orgId);
    expect(await listTitles(carolAtAlice)).not.toContain("Alice's secret note");
    expect((await mcpAs(carolAtAlice.token).tool("get_note", { id: aliceNote.id })).result?.isError).toBe(true);
  });
});

describe("roles: admin-only tools and changes that apply on the next call", () => {
  let admin: ConnectedUser;
  let member: ConnectedUser;

  beforeAll(async () => {
    admin = await connectUser("Dana Admin");
    const newcomer = await connectUser("Eli Member");
    await companyAdmin.addMember(admin.orgId, newcomer.userId, "member");
    member = await reconnect(newcomer, admin.orgId);
  });

  it("lets an admin list the company's members", async () => {
    const response = await mcpAs(admin.token).tool("list_company_members");
    const members = (response.result?.structuredContent?.members ?? []) as { name: string; role: string }[];

    expect(members.map((m) => [m.name, m.role])).toEqual([
      ["Dana Admin", "admin"],
      ["Eli Member", "member"],
    ]);
  });

  it("gives a member a clear 403-style error from the admin tool", async () => {
    const response = await mcpAs(member.token).tool("list_company_members");

    expect(response.result?.isError).toBe(true);
    expect(response.result?.content?.[0]?.text).toContain("Forbidden (403)");
  });

  it("applies a promotion and a demotion on the very next call, with the same token", async () => {
    await companyAdmin.setRole(admin.orgId, member.userId, "admin");
    const promoted = await mcpAs(member.token).tool("list_company_members");
    await companyAdmin.setRole(admin.orgId, member.userId, "member");
    const demoted = await mcpAs(member.token).tool("list_company_members");

    expect(promoted.result?.isError).not.toBe(true);
    expect(demoted.result?.isError).toBe(true);
  });

  it("lets only a company admin register an SSO provider (enforced by the server)", async () => {
    const provider = (providerId: string) => ({
      providerId,
      issuer: "https://idp.example.com",
      domain: `${providerId}.example.com`,
      organizationId: admin.orgId,
      oidcConfig: { clientId: "client", clientSecret: "secret", skipDiscovery: true },
    });
    const register = (user: ConnectedUser, providerId: string) =>
      user.browser.fetch("/api/auth/sso/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(provider(providerId)),
      });

    expect((await register(member, "member-attempt")).status).toBe(403);
    expect((await register(admin, "admin-provider")).status).toBe(200);
  });

  it("refuses password sign-up for a domain with a verified SSO provider, so no one can squat an address", async () => {
    const signUp = (email: string) =>
      exports.default.fetch(`${BASE}/api/auth/sign-up/email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: BASE },
        body: JSON.stringify({ name: "Squatter", email, password: "correct-horse-battery" }),
      });

    // admin-provider.example.com got an SSO provider in the test above, but it
    // hasn't proved it owns the domain yet: that must not block anyone.
    expect((await signUp("first@admin-provider.example.com")).status).toBe(200);
    // Once the DNS check passes, password sign-up for the domain is refused.
    await env.AUTH_DB.prepare('UPDATE "ssoProvider" SET "domainVerified" = 1 WHERE "providerId" = ?')
      .bind("admin-provider")
      .run();
    expect((await signUp("ceo@admin-provider.example.com")).status).toBe(403);
    // Exact match only: a longer domain is a different one.
    expect((await signUp("ceo@sub.admin-provider.example.com")).status).toBe(200);
    expect((await signUp("someone@no-sso.example.com")).status).toBe(200);
  });

  it("refuses every request from someone removed from the company", async () => {
    const removed = await connectUser("Fay Leaving");
    await companyAdmin.addMember(admin.orgId, removed.userId, "member");
    const connected = await reconnect(removed, admin.orgId);
    expect((await postMcp("tools/list", {}, connected.token)).status).toBe(200);

    await companyAdmin.remove(admin.orgId, removed.userId);

    expect((await postMcp("tools/list", {}, connected.token)).status).toBe(403);
  });
});
