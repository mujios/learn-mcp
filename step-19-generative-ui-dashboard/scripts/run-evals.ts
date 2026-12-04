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
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { connect, mcpCall } from "./oauth-client.ts";

const MODEL = "claude-opus-5-5";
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
  /** contains: part of a string; includes: every listed item is in the array (in any order). */
  argsMatch?: "equals" | "contains" | "includes";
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
const { values: flags } = parseArgs({ options: { only: { type: "string" }, set: { type: "string", default: "tool-selection" } } });
// tool-selection (step 17) or dashboard (step 19): evals/<set>.json, results in evals/results/<set>-claude-api.md
const SET = /^[a-z-]+$/.test(flags.set ?? "") ? (flags.set as string) : "tool-selection";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name} in .env (see evals/README.md).`);
  return value;
}
const origin = new URL(required("EVAL_SERVER_URL")).origin;
const resource = `${origin}/mcp`;
const minPass = Number(process.env.EVAL_MIN_PASS ?? "0.9");

// --- 1. Sign in, read-only, and 2. which widget each tool opens ---

const signIn = () => connect(origin, { email: required("EVAL_EMAIL"), password: required("EVAL_PASSWORD") }, READ_ONLY_SCOPE);

async function widgetsByTool(token: string): Promise<Map<string, string>> {
  const list = await mcpCall(origin, "tools/list", {}, token);
  const tools = (list.result?.tools ?? []) as { name: string; _meta?: { ui?: { resourceUri?: string } } }[];
  if (tools.length === 0) throw new Error(`tools/list returned no tools (HTTP ${list.status})`);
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
    if (mode === "includes" && Array.isArray(want)) {
      return Array.isArray(got) && want.every((item) => got.includes(item));
    }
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

const all = (JSON.parse(readFileSync(`evals/${SET}.json`, "utf8")) as { prompts: EvalCase[] }).prompts;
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
  `# ${SET} evals: Claude API (${MODEL}, MCP connector)`,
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
const resultName = SET === "tool-selection" ? "claude-api" : `${SET}-claude-api`;
writeFileSync(`evals/results/${resultName}.md`, table);
writeFileSync(`evals/results/${resultName}.json`, `${JSON.stringify({ model: MODEL, ranAt: new Date().toISOString(), passed, total: outcomes.length, outcomes }, null, 2)}\n`);
console.log(`\n${passed}/${outcomes.length} passed. Results: evals/results/${resultName}.md`);
process.exitCode = rate >= minPass ? 0 : 1;
