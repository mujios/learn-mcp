/**
 * The tool-selection evals (step 17): does the model pick the right tool, with
 * the right arguments, for realistic requests? Ordinary tests can't answer
 * that: it depends on the tool names and descriptions, which are prompts.
 *
 *   yarn evals                 all 30 prompts in evals/tool-selection.json
 *   yarn evals --only chart-01,policy-01
 *
 * How it works:
 * 1. Signs in to the DEPLOYED server through its real OAuth flow, as the eval
 *    account, asking only for stockroom:read. The model can try any tool, but
 *    nothing it does can change data: write tools answer "Forbidden (403)",
 *    and the call it chose is still recorded.
 * 2. Reads the server's tools/list once, for each tool's widget
 *    (_meta.ui.resourceUri), so the results show which screen a host would open.
 * 3. Sends each prompt to the Claude API with the server attached through the
 *    MCP connector (Anthropic calls the server; this script never does).
 * 4. Writes evals/results/claude-api.md (and .json): per prompt, the tools the
 *    model called, whether the expected one was among them with the expected
 *    arguments, and the widget. Exits 1 if fewer than EVAL_MIN_PASS pass.
 *
 * Needs, in .env (never committed): ANTHROPIC_API_KEY, EVAL_SERVER_URL (the
 * deployed Worker's origin), EVAL_EMAIL and EVAL_PASSWORD (an account on it
 * with sales data: yarn db:seed:production --email ...). It costs a little per
 * run (30 requests with ~35 tool definitions each): see evals/README.md.
 * Prints no token, password or key.
 */
import Anthropic from "@anthropic-ai/sdk";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

const MODEL = "claude-opus-5-5";
const PROTOCOL = "2026-07-28";
const REDIRECT = "http://127.0.0.1:9999/callback";
const READ_ONLY_SCOPE = "openid profile email stockroom:read";
const SERVER_NAME = "stockroom";
const CONCURRENCY = 3;
/** Requests the model can't finish in one response (pause_turn) get this many continuations. */
const MAX_CONTINUATIONS = 3;

type EvalCase = {
  id: string;
  who: string;
  prompt: string;
  tool: string;
  also?: string[];
  args?: Record<string, unknown>;
  argsMatch?: "equals" | "contains";
};
type Call = { name: string; input: Record<string, unknown> };
type Outcome = {
  id: string;
  who: string;
  prompt: string;
  expected: string;
  calls: Call[];
  toolOk: boolean;
  argsOk: boolean;
  widget: string | null;
  pass: boolean;
  note: string;
};

if (existsSync(".env")) process.loadEnvFile(".env");
const { values: flags } = parseArgs({ options: { only: { type: "string" } } });

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name} in .env (see evals/README.md).`);
  return value;
}
const origin = new URL(required("EVAL_SERVER_URL")).origin;
const resource = `${origin}/mcp`;
const minPass = Number(process.env.EVAL_MIN_PASS ?? "0.9");

// --- 1. Sign in through the server's own OAuth flow (PKCE, consent, token) ---

/** A tiny browser: a cookie jar and no automatic redirects. */
class Browser {
  private cookies = new Map<string, string>();
  async fetch(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("origin", origin);
    if (this.cookies.size > 0) headers.set("cookie", [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "));
    const response = await fetch(new URL(path, origin), { ...init, headers, redirect: "manual" });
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

async function signIn(): Promise<string> {
  const browser = new Browser();
  const client = await browser.post<{ client_id: string }>("/api/auth/oauth2/register", {
    client_name: "Stockroom evals",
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
    state: "evals",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource,
    scope: READ_ONLY_SCOPE,
  });
  const authorize = await browser.fetch(`/api/auth/oauth2/authorize?${query}`);
  const start = authorize.headers.get("location") ?? ((await authorize.json()) as { url: string }).url;
  const oauthQuery = new URL(start, origin).search.slice(1);
  const signed = await browser.post<{ url: string; message?: string }>("/api/auth/sign-in/email", {
    email: required("EVAL_EMAIL"),
    password: required("EVAL_PASSWORD"),
    oauth_query: oauthQuery,
  });
  if (!signed.ok) throw new Error(`sign-in failed (${signed.status}): check EVAL_EMAIL and EVAL_PASSWORD`);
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

// --- 2. Which widget each tool opens, from the server itself ---

async function widgetsByTool(token: string): Promise<Map<string, string>> {
  const response = await fetch(resource, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
      "mcp-protocol-version": PROTOCOL,
      "mcp-method": "tools/list",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: { _meta: { "io.modelcontextprotocol/protocolVersion": PROTOCOL, "io.modelcontextprotocol/clientCapabilities": {} } },
    }),
  });
  const body = await response.text();
  const json = (response.headers.get("content-type") ?? "").includes("text/event-stream")
    ? JSON.parse(body.split("\n").find((line) => line.startsWith("data:"))?.slice(5) ?? "{}")
    : JSON.parse(body || "{}");
  const tools = (json.result?.tools ?? []) as { name: string; _meta?: { ui?: { resourceUri?: string } } }[];
  if (tools.length === 0) throw new Error(`tools/list returned no tools (HTTP ${response.status})`);
  return new Map(tools.flatMap((t) => (t._meta?.ui?.resourceUri ? [[t.name, t._meta.ui.resourceUri] as const] : [])));
}

// --- 3. One prompt through the Claude API's MCP connector ---

const SYSTEM =
  "You are Stockroom's sales assistant, used by a small distributor's owner, sales manager and staff. " +
  "Use the stockroom tools to answer from the company's own data. Today is " +
  new Date().toISOString().slice(0, 10) +
  ".";

async function callsFor(client: Anthropic, token: string, prompt: string): Promise<{ calls: Call[]; note: string }> {
  const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: "user", content: prompt }];
  const calls: Call[] = [];
  for (let round = 0; round <= MAX_CONTINUATIONS; round++) {
    const response = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 8000,
      betas: ["mcp-client-2025-11-20", "server-side-fallback-2026-07-01"],
      // If a safety classifier declines, the API retries on a suitable model in the same call.
      fallbacks: "default",
      system: SYSTEM,
      mcp_servers: [{ type: "url", url: resource, name: SERVER_NAME, authorization_token: token }],
      tools: [{ type: "mcp_toolset", mcp_server_name: SERVER_NAME }],
      messages,
    });
    for (const block of response.content) {
      if (block.type === "mcp_tool_use") calls.push({ name: block.name, input: (block.input ?? {}) as Record<string, unknown> });
    }
    if (response.stop_reason === "refusal") return { calls, note: `refused (${response.stop_details?.category ?? "no category"})` };
    if (response.stop_reason !== "pause_turn") return { calls, note: "" };
    // The server-side tool loop paused: send the turn back to let it continue.
    messages.push({ role: "assistant", content: response.content });
  }
  return { calls, note: "stopped after the continuation limit" };
}

// --- 4. Judging ---

function argsMatch(expected: Record<string, unknown> | undefined, actual: Record<string, unknown>, mode: EvalCase["argsMatch"]): boolean {
  if (expected === undefined) return true;
  return Object.entries(expected).every(([key, want]) => {
    const got = actual[key];
    if (typeof want === "string" && typeof got === "string") {
      const a = got.toLowerCase();
      const b = want.toLowerCase();
      return mode === "contains" ? a.includes(b) || b.includes(a) : a === b;
    }
    return JSON.stringify(got) === JSON.stringify(want);
  });
}

function judge(c: EvalCase, calls: Call[], widgets: Map<string, string>, note: string): Outcome {
  const accepted = [c.tool, ...(c.also ?? [])];
  const chosen = calls.find((call) => accepted.includes(call.name));
  const toolOk = chosen !== undefined;
  // Arguments are checked only when the expected tool itself was chosen.
  const argsOk = chosen === undefined ? false : chosen.name !== c.tool || argsMatch(c.args, chosen.input, c.argsMatch);
  return {
    id: c.id,
    who: c.who,
    prompt: c.prompt,
    expected: accepted.join(" or "),
    calls,
    toolOk,
    argsOk,
    widget: chosen ? (widgets.get(chosen.name) ?? null) : null,
    pass: toolOk && argsOk,
    note,
  };
}

// --- Run ---

const all = (JSON.parse(readFileSync("evals/tool-selection.json", "utf8")) as { prompts: EvalCase[] }).prompts;
const only = flags.only?.split(",");
const cases = only ? all.filter((c) => only.includes(c.id)) : all;
if (cases.length === 0) throw new Error("No eval cases selected.");

const token = await signIn();
console.log(`Signed in to ${origin} (read-only). Running ${cases.length} prompt(s) on ${MODEL}...`);
const widgets = await widgetsByTool(token);
const client = new Anthropic();

const outcomes: Outcome[] = [];
for (let i = 0; i < cases.length; i += CONCURRENCY) {
  const batch = cases.slice(i, i + CONCURRENCY);
  const results = await Promise.all(
    batch.map(async (c) => {
      try {
        const { calls, note } = await callsFor(client, token, c.prompt);
        return judge(c, calls, widgets, note);
      } catch (error) {
        // A failed request is a failed case, with the error type (never a key or token).
        const label = error instanceof Anthropic.APIError ? `API error ${error.status}` : (error as Error).name;
        return judge(c, [], widgets, label);
      }
    }),
  );
  for (const outcome of results) {
    console.log(`${outcome.pass ? "PASS" : "FAIL"} ${outcome.id}: ${outcome.calls.map((call) => call.name).join(", ") || "no tool"}${outcome.note ? ` (${outcome.note})` : ""}`);
  }
  outcomes.push(...results);
}

const passed = outcomes.filter((o) => o.pass).length;
const rate = passed / outcomes.length;
const cell = (text: string) => text.replaceAll("|", "\\|");
const table = [
  `# Tool-selection evals: Claude API (${MODEL}, MCP connector)`,
  "",
  `Run ${new Date().toISOString()} against ${resource}, signed in read-only. **${passed}/${outcomes.length} passed (${Math.round(rate * 100)}%).**`,
  "",
  "| # | Who | Request | Expected | Model called | Args | Widget | Result |",
  "| --- | --- | --- | --- | --- | --- | --- | --- |",
  ...outcomes.map(
    (o) =>
      `| ${o.id} | ${o.who} | ${cell(o.prompt)} | ${o.expected} | ${o.calls.map((call) => call.name).join(", ") || "none"} | ${o.toolOk ? (o.argsOk ? "ok" : "wrong") : "-"} | ${o.widget ?? "-"} | ${o.pass ? "PASS" : `FAIL${o.note ? ` (${cell(o.note)})` : ""}`} |`,
  ),
  "",
].join("\n");
mkdirSync("evals/results", { recursive: true });
writeFileSync("evals/results/claude-api.md", table);
writeFileSync("evals/results/claude-api.json", `${JSON.stringify({ model: MODEL, ranAt: new Date().toISOString(), passed, total: outcomes.length, outcomes }, null, 2)}\n`);
console.log(`\n${passed}/${outcomes.length} passed. Results: evals/results/claude-api.md`);
process.exitCode = rate >= minPass ? 0 : 1;
