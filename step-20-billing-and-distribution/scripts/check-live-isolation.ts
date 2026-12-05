/**
 * The release gate for tenant isolation (step 18): run against a DEPLOYED
 * server (staging before every production release, and production after).
 *
 *   yarn check:live https://learn-mcp-step-18-staging.<subdomain>.workers.dev
 *
 * The full cross-tenant suite (tests/tenancy) and every other test run in CI on the
 * exact commit. This proves the same rules hold in the deployed environment,
 * with its real sign-in, Durable Objects, KV and Neon branch:
 *
 *   1. /mcp without a token is 401 and names the protected-resource metadata
 *   2. two brand-new users sign up through OAuth; each gets their own company
 *   3. A changes A's playbook; B still sees B's own, never A's
 *   4. A's audit log shows A's change; B's shows none of A's calls
 *   5. A starts a sales report; B asking for it gets "No report", like a made-up ID
 *   6. B can't read A's report through the task resource either
 *
 * Needs no secrets: the users are new each run (random addresses at
 * example.com). Prints PASS/FAIL lines only; exits 1 on any failure.
 */
import { randomBytes } from "node:crypto";
import { connect, mcpCall, type RpcResponse } from "./oauth-client.ts";

const origin = new URL(process.argv[2] ?? process.env.CHECK_SERVER_URL ?? "").origin;
if (!origin || origin === "null") throw new Error("Usage: yarn check:live <deployed server URL>");

const SCOPE = "openid profile email offline_access stockroom:read stockroom:write stockroom:admin";
const results: boolean[] = [];
function check(label: string, ok: boolean, detail = ""): void {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"} ${label}${detail ? ` - ${detail}` : ""}`);
}
const text = (r: RpcResponse) => r.result?.content?.[0]?.text ?? r.error?.message ?? "";

/** A tool call; a confirmation (two-call fallback) is sent straight back, as a user who agrees. */
async function tool(token: string, name: string, args: Record<string, unknown> = {}): Promise<RpcResponse> {
  const first = await mcpCall(origin, "tools/call", { name, arguments: args }, token);
  const sealed = first.result?.structuredContent?.confirmation_token;
  if (typeof sealed !== "string") return first;
  return mcpCall(origin, "tools/call", { name, arguments: { ...args, confirmation_token: sealed } }, token);
}

// 1. No token, no entry.
const pinned = process.env.WORKERS_VERSION_OVERRIDE;
const anonymous = await fetch(`${origin}/mcp`, {
  method: "POST",
  headers: pinned ? { "Cloudflare-Workers-Version-Overrides": pinned } : {},
});
check(
  "without a token: 401 with the resource metadata",
  anonymous.status === 401 && (anonymous.headers.get("www-authenticate") ?? "").includes("oauth-protected-resource"),
);

// 2. Two new users, two companies.
const run = randomBytes(4).toString("hex");
const account = (who: string) => ({
  email: `release-${run}-${who}@example.com`,
  password: randomBytes(18).toString("base64url"),
  name: `Release check ${who.toUpperCase()}`,
});
const tokenA = await connect(origin, account("a"), SCOPE, true);
const tokenB = await connect(origin, account("b"), SCOPE, true);
const whoA = (await tool(tokenA, "get_current_user")).result?.structuredContent as { company?: { id?: string } } | undefined;
const whoB = (await tool(tokenB, "get_current_user")).result?.structuredContent as { company?: { id?: string } } | undefined;
check("two new users signed up, each in their own company", Boolean(whoA && whoB) && JSON.stringify(whoA) !== JSON.stringify(whoB));

// 3. Playbooks are per company.
const target = 1_000_000 + Number.parseInt(run.slice(0, 4), 16);
const saved = await tool(tokenA, "update_company_playbook", { monthly_sales_target: target });
check("A saves A's playbook", saved.result?.isError !== true && !saved.error, text(saved).slice(0, 80));
const playbookA = JSON.stringify((await tool(tokenA, "get_company_playbook")).result?.structuredContent ?? {});
const playbookB = await tool(tokenB, "get_company_playbook");
check("A reads A's target back", playbookA.includes(String(target)));
check("B never sees A's playbook", !JSON.stringify(playbookB).includes(String(target)) && !playbookB.error);

// 4. Audit logs are per company.
const auditA = (await tool(tokenA, "list_audit_log", { tool: "update_company_playbook" })).result?.structuredContent as { entries?: unknown[] } | undefined;
const auditB = await tool(tokenB, "list_audit_log", { tool: "update_company_playbook" });
check("A's audit log has A's change", (auditA?.entries?.length ?? 0) > 0);
check("B's audit log has none of A's calls", ((auditB.result?.structuredContent as { entries?: unknown[] } | undefined)?.entries?.length ?? -1) === 0);

// 5 and 6. Background work (a Workflow run) belongs to its company.
const started = await tool(tokenA, "start_sales_report", { year: new Date().getUTCFullYear() - 1 });
const reportId = (started.result?.structuredContent as { report_id?: string } | undefined)?.report_id;
check("A starts a sales report", typeof reportId === "string", text(started).slice(0, 80));
if (typeof reportId === "string") {
  const fromB = await tool(tokenB, "get_report_status", { report_id: reportId });
  const madeUp = await tool(tokenB, "get_report_status", { report_id: `rpt_${"0".repeat(32)}` });
  check("B asking for A's report gets the same answer as a made-up ID", fromB.result?.isError === true && text(fromB).replace(reportId, "ID") === text(madeUp).replace(`rpt_${"0".repeat(32)}`, "ID"));
  const viaTask = await mcpCall(origin, "tasks/get", { taskId: reportId }, tokenB);
  check("B can't read A's report as a task", viaTask.error !== undefined || viaTask.result?.isError === true);
}

const failed = results.filter((ok) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} live isolation checks passed on ${origin}`);
process.exitCode = failed === 0 ? 0 : 1;
