/**
 * The release gate for tenant isolation (step 18): run against a DEPLOYED
 * server (staging before every production release, and production after).
 *
 *   yarn check:live https://learn-mcp-step-21-staging.<subdomain>.workers.dev
 *
 * The full cross-tenant suite (tests/tenancy) and every other test run in CI on the
 * exact commit. This proves the same rules hold in the deployed environment,
 * with its real sign-in, Durable Objects, KV and Neon branch:
 *
 *   1. /mcp without a token is 401 and names the protected-resource metadata
 *   2. two brand-new users sign up through OAuth; each gets their own company
 *   3. A adds a property and a unit; B never sees them
 *   4. A opens a ticket; B asking for it by ID gets the same answer as a made-up ID
 *   5. A's audit log shows A's change; B's shows none of A's calls
 *   6. B's event log stays empty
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

// 3. Properties are per company.
const building = `Release Check Tower ${run}`;
const added = await tool(tokenA, "add_property", { name: building, address: "1 Test Road", city: "Lahore", kind: "residential" });
check("A adds a property to A's company", added.result?.isError !== true && !added.error, text(added).slice(0, 80));
const unit = await tool(tokenA, "add_unit", { property: building, label: "T-1", asking_rent: 50000 });
check("A adds a unit to it", unit.result?.isError !== true && !unit.error, text(unit).slice(0, 80));
const listA = JSON.stringify((await tool(tokenA, "list_properties")).result?.structuredContent ?? {});
const listB = await tool(tokenB, "list_properties");
check("A sees A's property", listA.includes(building));
check("B never sees A's property", !JSON.stringify(listB).includes(building) && !listB.error);

// 4. A maintenance ticket by ID belongs to its company.
const opened = await tool(tokenA, "open_ticket", { unit: "T-1", property: building, title: "Release check leak", description: "A test ticket from the release gate." });
const ticketId = (opened.result?.structuredContent as { ticket_id?: number } | undefined)?.ticket_id;
check("A opens a ticket", typeof ticketId === "number", text(opened).slice(0, 80));
if (typeof ticketId === "number") {
  const fromB = await tool(tokenB, "get_ticket", { ticket_id: ticketId });
  const madeUp = await tool(tokenB, "get_ticket", { ticket_id: 99_999_999 });
  check(
    "B asking for A's ticket gets the same answer as a made-up ID",
    fromB.result?.isError === true && text(fromB).replace(String(ticketId), "ID") === text(madeUp).replace("99999999", "ID"),
  );
}

// 5. Audit logs are per company.
const auditA = (await tool(tokenA, "list_audit_log", { tool: "add_property" })).result?.structuredContent as { entries?: unknown[] } | undefined;
const auditB = await tool(tokenB, "list_audit_log", { tool: "add_property" });
check("A's audit log has A's change", (auditA?.entries?.length ?? 0) > 0);
check("B's audit log has none of A's calls", ((auditB.result?.structuredContent as { entries?: unknown[] } | undefined)?.entries?.length ?? -1) === 0);

// 6. Events are per company: B's log stays empty while A's ticket is recorded.
const eventsB = await tool(tokenB, "list_recent_events");
check("B's event log has none of A's events", text(eventsB).includes("no events yet"), text(eventsB).slice(0, 80));

const failed = results.filter((ok) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} live isolation checks passed on ${origin}`);
process.exitCode = failed === 0 ? 0 : 1;
