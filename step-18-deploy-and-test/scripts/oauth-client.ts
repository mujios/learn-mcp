/**
 * Connecting to a DEPLOYED server the way Claude or ChatGPT does: register a
 * client, sign in (or sign up), consent, and swap the code for an access
 * token (OAuth 2.1 with PKCE). Used by the evals and the live isolation
 * check. Prints nothing; never logs a token or password.
 */
import { createHash, randomBytes } from "node:crypto";

const REDIRECT = "http://127.0.0.1:9999/callback";
export const PROTOCOL = "2026-07-28";

/**
 * During a gradual (canary) release, WORKERS_VERSION_OVERRIDE pins every
 * request to the NEW version, whatever share of traffic it has, through
 * Cloudflare's version-override header. Its value looks like
 * learn-mcp-step-18="<version id>". Unset: normal routing.
 */
function withVersionOverride(headers: Headers): Headers {
  const override = process.env.WORKERS_VERSION_OVERRIDE;
  if (override) headers.set("Cloudflare-Workers-Version-Overrides", override);
  return headers;
}

/** A tiny browser: a cookie jar and no automatic redirects. */
class Browser {
  private cookies = new Map<string, string>();
  // A plain field, not a constructor parameter property: Node runs these
  // scripts by stripping types, which can't rewrite parameter properties.
  private readonly origin: string;
  constructor(origin: string) {
    this.origin = origin;
  }
  async fetch(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("origin", this.origin);
    withVersionOverride(headers);
    if (this.cookies.size > 0) headers.set("cookie", [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "));
    const response = await fetch(new URL(path, this.origin), { ...init, headers, redirect: "manual" });
    for (const cookie of response.headers.getSetCookie()) {
      const [pair = ""] = cookie.split(";");
      const i = pair.indexOf("=");
      this.cookies.set(pair.slice(0, i), pair.slice(i + 1));
    }
    return response;
  }
  async post<T>(path: string, body: unknown): Promise<{ ok: boolean; status: number; data: T }> {
    const response = await this.fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { ok: response.ok, status: response.status, data: (await response.json().catch(() => ({}))) as T };
  }
}

export type Account = { email: string; password: string; name?: string };

/**
 * An access token for `origin`'s /mcp, with `scope`. Signs in; with
 * `signUp`, creates the account first if it doesn't exist (its own company).
 */
export async function connect(origin: string, account: Account, scope: string, signUp = false): Promise<string> {
  const browser = new Browser(origin);
  const resource = `${origin}/mcp`;
  const client = await browser.post<{ client_id: string }>("/api/auth/oauth2/register", {
    client_name: "Stockroom release checks",
    redirect_uris: [REDIRECT],
    token_endpoint_auth_method: "none",
  });
  if (!client.ok) throw new Error(`client registration failed (${client.status})`);
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const query = new URLSearchParams({
    response_type: "code",
    client_id: client.data.client_id,
    redirect_uri: REDIRECT,
    state: "release",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource,
    scope,
  });
  const authorize = await browser.fetch(`/api/auth/oauth2/authorize?${query}`);
  const start = authorize.headers.get("location") ?? ((await authorize.json()) as { url: string }).url;
  const oauthQuery = new URL(start, origin).search.slice(1);

  let signed = signUp
    ? await browser.post<{ url: string }>("/api/auth/sign-up/email", {
        name: account.name ?? "Release check",
        email: account.email,
        password: account.password,
        oauth_query: oauthQuery,
      })
    : { ok: false, status: 0, data: { url: "" } };
  if (!signed.ok) {
    signed = await browser.post<{ url: string }>("/api/auth/sign-in/email", {
      email: account.email,
      password: account.password,
      oauth_query: oauthQuery,
    });
  }
  if (!signed.ok) throw new Error(`sign-in failed (${signed.status})`);

  let next = signed.data.url;
  for (let hop = 0; hop < 6 && !next.startsWith(REDIRECT); hop++) {
    const page = new URL(next, origin);
    const q = page.search.slice(1);
    if (page.pathname === "/select-company") {
      const companies = (await (await browser.fetch("/api/auth/organization/list")).json()) as { id: string }[];
      await browser.post("/api/auth/organization/set-active", { organizationId: companies[0]?.id });
      next = (await browser.post<{ url: string }>("/api/auth/oauth2/continue", { postLogin: true, oauth_query: q })).data.url;
    } else if (page.pathname === "/consent") {
      next = (await browser.post<{ url: string }>("/api/auth/oauth2/consent", { accept: true, oauth_query: q })).data.url;
    } else {
      throw new Error(`unexpected sign-in page ${page.pathname}`);
    }
  }
  const code = new URL(next).searchParams.get("code");
  if (code === null) throw new Error("no authorization code");
  const token = await browser.fetch("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT,
      client_id: client.data.client_id,
      code_verifier: verifier,
      resource,
    }),
  });
  const { access_token: accessToken } = (await token.json()) as { access_token?: string };
  if (!accessToken) throw new Error("no access token");
  return accessToken;
}

export type RpcResponse = {
  status: number;
  result?: { content?: { text?: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean; tools?: unknown[]; [key: string]: unknown };
  error?: { code: number; message: string };
};

/** One MCP request over Streamable HTTP, 2026-07-28 style (no session, no initialize). */
export async function mcpCall(origin: string, method: string, params: Record<string, unknown>, token?: string): Promise<RpcResponse> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": PROTOCOL,
    "mcp-method": method,
  };
  if (typeof params.name === "string") headers["mcp-name"] = params.name;
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await fetch(`${origin}/mcp`, {
    method: "POST",
    headers: withVersionOverride(new Headers(headers)),
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": PROTOCOL, "io.modelcontextprotocol/clientCapabilities": {} } },
    }),
  });
  const body = await response.text();
  const json = (response.headers.get("content-type") ?? "").includes("text/event-stream")
    ? JSON.parse(body.split("\n").find((line) => line.startsWith("data:"))?.slice(5) ?? "{}")
    : JSON.parse(body || "{}");
  return { status: response.status, ...json };
}
