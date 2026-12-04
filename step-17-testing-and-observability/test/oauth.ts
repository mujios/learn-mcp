import { env, exports } from "cloudflare:workers";

/**
 * Connects a brand-new user the way Claude or ChatGPT does: register a client,
 * authorize with PKCE, sign up on the sign-in page, consent, and exchange the
 * code for an access token. Tests then call /mcp with that real token.
 */

const BASE = env.BETTER_AUTH_URL;
const REDIRECT_URI = "http://127.0.0.1:9999/callback";
/** What Claude and ChatGPT ask for: the scopes in the server's 401 challenge. */
export const ALL_SCOPES = "openid profile email offline_access stockroom:read stockroom:write stockroom:admin";


export class Browser {
  private readonly cookies = new Map<string, string>();

  async fetch(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    // An Origin makes Better Auth answer redirects as JSON {redirect, url}.
    headers.set("origin", BASE);
    if (this.cookies.size > 0) headers.set("cookie", this.cookieHeader());
    const response = await exports.default.fetch(
      new Request(new URL(path, BASE), { ...init, headers, redirect: "manual" }),
    );
    for (const setCookie of response.headers.getSetCookie()) {
      const [pair = ""] = setCookie.split(";");
      const split = pair.indexOf("=");
      this.cookies.set(pair.slice(0, split), pair.slice(split + 1));
    }
    return response;
  }

  async post<T>(path: string, body: Record<string, unknown>): Promise<T> {
    const response = await this.fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = (await response.json()) as T;
    if (!response.ok) throw new Error(`${path} failed (${response.status}): ${JSON.stringify(data)}`);
    return data;
  }

  cookieHeader(): string {
    return [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
  }
}

const base64Url = (bytes: ArrayBuffer | Uint8Array): string =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");

let userCount = 0;

/** A signed-in browser that can (re)connect the AI client and get tokens. */
export type ConnectedUser = {
  token: string;
  userId: string;
  orgId: string;
  email: string;
  browser: Browser;
};

/** Sign up a brand-new user and connect, like adding the connector the first time. */
export async function connectUser(name = "Test User", scope = ALL_SCOPES): Promise<ConnectedUser> {
  const browser = new Browser();
  const email = `user${++userCount}-${crypto.randomUUID()}@example.com`;
  const token = await authorize(browser, scope, (oauthQuery) =>
    browser.post<{ url: string }>("/api/auth/sign-up/email", {
      name,
      email,
      password: "correct-horse-battery",
      oauth_query: oauthQuery,
    }),
  );
  return { ...token, email, browser };
}

/**
 * Connect again with an existing session, choosing a company on the
 * "Choose a company" page: how a person in several companies connects one.
 */
export async function reconnect(user: ConnectedUser, orgId: string, scope = ALL_SCOPES): Promise<ConnectedUser> {
  const token = await authorize(
    user.browser,
    scope,
    async (_oauthQuery, startUrl) => ({ url: startUrl }),
    orgId,
  );
  return { ...user, ...token };
}

async function authorize(
  browser: Browser,
  scope: string,
  signIn: (oauthQuery: string, startUrl: string) => Promise<{ url: string }>,
  chooseOrgId?: string,
): Promise<{ token: string; userId: string; orgId: string }> {
  // 1. The client registers itself (DCR here; Claude may use a metadata document).
  const client = await browser.post<{ client_id: string }>("/api/auth/oauth2/register", {
    client_name: "Test client",
    redirect_uris: [REDIRECT_URI],
    token_endpoint_auth_method: "none",
  });

  // 2. Authorization request with PKCE, for this server's /mcp resource.
  const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64Url(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
  );
  const resource = `${BASE}/mcp`;
  const query = new URLSearchParams({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: REDIRECT_URI,
    state: "test-state",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource,
    scope,
  });
  // Better Auth answers with a 302 or, for fetch-style requests, JSON {url}.
  const authorizeResponse = await browser.fetch(`/api/auth/oauth2/authorize?${query}`);
  const start = {
    url:
      authorizeResponse.headers.get("location") ??
      (await authorizeResponse.json<{ url: string }>()).url,
  };

  // 3. Sign in (or reuse the session), then follow the pages until the code comes back.
  let next = (await signIn(new URL(start.url, BASE).search.slice(1), start.url)).url;
  for (let hop = 0; hop < 5 && !next.startsWith(REDIRECT_URI); hop++) {
    const page = new URL(next, BASE);
    const oauthQuery = page.search.slice(1);
    if (page.pathname === "/select-company") {
      const companies = await (await browser.fetch("/api/auth/organization/list")).json<{ id: string }[]>();
      const organizationId = chooseOrgId ?? companies[0]?.id;
      await browser.post("/api/auth/organization/set-active", { organizationId });
      next = (await browser.post<{ url: string }>("/api/auth/oauth2/continue", { postLogin: true, oauth_query: oauthQuery })).url;
    } else if (page.pathname === "/consent") {
      next = (await browser.post<{ url: string }>("/api/auth/oauth2/consent", { accept: true, oauth_query: oauthQuery })).url;
    } else {
      throw new Error(`Unexpected page in the OAuth flow: ${next}`);
    }
  }
  const code = new URL(next).searchParams.get("code");
  if (code === null) throw new Error(`No authorization code: ${next}`);

  // 4. Exchange the code for an access token bound to /mcp.
  const tokenResponse = await browser.fetch("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT_URI,
      client_id: client.client_id,
      code_verifier: verifier,
      resource,
    }),
  });
  const { access_token: token } = await tokenResponse.json<{ access_token: string }>();
  const claims = decodeClaims(token);
  return { token, userId: claims.sub, orgId: claims.org_id };
}

export function decodeClaims(token: string): { sub: string; org_id: string; aud: string | string[] } {
  const payload = token.split(".")[1] ?? "";
  return JSON.parse(atob(payload.replaceAll("-", "+").replaceAll("_", "/")));
}

/** Admin actions done straight in D1, standing in for an admin's invite or role change. */
export const companyAdmin = {
  async addMember(orgId: string, userId: string, role: "member" | "admin"): Promise<void> {
    await env.AUTH_DB.prepare(
      'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
    )
      .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString())
      .run();
  },
  async setRole(orgId: string, userId: string, role: "member" | "admin"): Promise<void> {
    await env.AUTH_DB.prepare('UPDATE "member" SET "role" = ? WHERE "organizationId" = ? AND "userId" = ?')
      .bind(role, orgId, userId)
      .run();
  },
  async remove(orgId: string, userId: string): Promise<void> {
    await env.AUTH_DB.prepare('DELETE FROM "member" WHERE "organizationId" = ? AND "userId" = ?')
      .bind(orgId, userId)
      .run();
  },
};
