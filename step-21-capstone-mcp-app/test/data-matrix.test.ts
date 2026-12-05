/**
 * The data matrix (book lesson 19.12): act as company A against every table
 * and every tool, and find nothing of company B's. Each layer is tested on
 * its own, so a bug in one can't hide behind the other:
 *
 *   1. The database: as stockroom_app, row-level security alone must keep
 *      A to A's rows, refuse writes for B, and show nothing with no company set.
 *   2. The code: as the owner (who bypasses RLS), each tool's SQL alone must
 *      return the same answer as under RLS. A missing WHERE shows up here.
 *   3. The tools: end to end over MCP as A, B's marker must never appear,
 *      and A must see its own data (which fails if a tool skips forTenant).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Query } from "../src/db/postgres";
import { PANEL_NAMES, buildPanel } from "../src/property/dashboard";
import { listProperties, listRenters, listUnits } from "../src/property/portfolio";
import { arrears, getInvoice, getLease, rentRoll } from "../src/property/rent";
import { getTicket, listTickets } from "../src/property/tickets";
import { mcpAs } from "./mcp-client";
import { type ConnectedUser, connectUser } from "./oauth";
import { COMPANY_TABLES, asAppWithoutCompany, asCompany, asOwner, deleteCompanies, ownerQuery, seedCompany } from "./property-data";

const MARKER = "Matrix Marker B";
const today = () => new Date().toISOString().slice(0, 10);

let a: ConnectedUser;
let b: ConnectedUser;
/** IDs of B's rows, for layer 2's "fetch B's row by ID as A" checks. */
let bIds: { lease: number; invoice: number; ticket: number };

beforeAll(async () => {
  [a, b] = await Promise.all([connectUser("Matrix A"), connectUser("Matrix B")]);
  await Promise.all([seedCompany(a.orgId), seedCompany(b.orgId)]);
  // Give B rows A could only ever see through a leak: a tenant, a property, a ticket.
  await asOwner(async (query) => {
    await query("UPDATE renters SET full_name = $2 WHERE org_id = $1 AND full_name = 'Sana Tariq'", [b.orgId, MARKER]);
    await query("UPDATE properties SET name = $2 WHERE org_id = $1 AND name = 'Mall Road Plaza'", [b.orgId, `${MARKER} Plaza`]);
    await query(
      `INSERT INTO maintenance_tickets (org_id, unit_id, title, description, priority, opened_by)
       SELECT $1, unit_id, $2, 'Only B has this', 'urgent', 'seed' FROM units WHERE org_id = $1 ORDER BY unit_id LIMIT 1`,
      [b.orgId, `${MARKER} ticket`],
    );
  });
  const [ids] = await ownerQuery(
    `SELECT (SELECT max(lease_id) FROM leases WHERE org_id = $1)::int AS lease,
            (SELECT max(invoice_id) FROM rent_invoices WHERE org_id = $1)::int AS invoice,
            (SELECT max(ticket_id) FROM maintenance_tickets WHERE org_id = $1)::int AS ticket`,
    [b.orgId],
  );
  bIds = { lease: Number(ids?.lease), invoice: Number(ids?.invoice), ticket: Number(ids?.ticket) };
});

afterAll(async () => {
  await deleteCompanies([a.orgId, b.orgId]);
});

describe("layer 1, the database: row-level security on its own", () => {
  it.each(COMPANY_TABLES)("as company A, %s holds only A's rows, and all of them", async (table) => {
    const seenByA = await asCompany(a.orgId, (query) =>
      query<{ org_id: string; n: number }>(`SELECT org_id, count(*)::int AS n FROM ${table} GROUP BY org_id`),
    );
    const [truth] = await ownerQuery(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [a.orgId]);

    // Only A's rows (some tables may have none for A at all).
    expect(seenByA.every((row) => row.org_id === a.orgId)).toBe(true);
    expect(seenByA.reduce((total, row) => total + row.n, 0)).toBe(truth?.n);
  });

  it.each(COMPANY_TABLES)("with no company set, %s shows no rows at all (fails closed)", async (table) => {
    const rows = await asAppWithoutCompany((query) => query(`SELECT count(*)::int AS n FROM ${table}`));

    expect(rows).toEqual([{ n: 0 }]);
  });

  it.each([
    ["properties", "INSERT INTO properties (org_id, name, address, city, kind) VALUES ($1, 'Planted', 'x', 'Lahore', 'residential')"],
    ["renters", "INSERT INTO renters (org_id, full_name) VALUES ($1, 'Planted')"],
    [
      "maintenance_tickets",
      "INSERT INTO maintenance_tickets (org_id, unit_id, title, description, opened_by) VALUES ($1, 1, 'Planted', 'x', 'x')",
    ],
  ])("as company A, writing a row for B into %s is refused (WITH CHECK)", async (_table, insert) => {
    const attempt = asCompany(a.orgId, (query) => query(insert, [b.orgId]), false);

    await expect(attempt).rejects.toThrow(/row-level security/);
  });

  it.each([
    // Money is append-only for the app: payments are never edited or deleted.
    "UPDATE payments SET amount = 1",
    "DELETE FROM payments",
    // An invoice is voided (status, reason), never deleted or re-priced.
    "UPDATE rent_invoices SET amount = 1",
    "DELETE FROM rent_invoices",
    "DELETE FROM leases",
    "DELETE FROM renters",
    "TRUNCATE maintenance_tickets",
    // The audit log is append-only for the app.
    "UPDATE audit_log SET outcome = 'ok'",
    "DELETE FROM audit_log",
    "UPDATE plans SET price_usd_cents = 0",
    "CREATE TABLE sneaky (id int)",
  ])("stockroom_app may not: %s", async (statement) => {
    const attempt = asCompany(a.orgId, (query) => query(statement), false);

    await expect(attempt).rejects.toThrow(/permission denied/);
  });

  it("the seed function is the owner's only: stockroom_app can't run it", async () => {
    const attempt = asCompany(a.orgId, (query) => query("SELECT seed_demo_portfolio($1, current_date)", [a.orgId]), false);
    await expect(attempt).rejects.toThrow(/permission denied/);
  });

  it("the owner can't TRUNCATE either (row-level security doesn't apply to TRUNCATE)", async () => {
    await expect(ownerQuery("TRUNCATE payments")).rejects.toThrow(/permission denied/);
  });

  it("every company table forces RLS, with USING and WITH CHECK on app.tenant_id", async () => {
    const tables = await ownerQuery(
      `SELECT c.relname AS table, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
         (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid
            AND pg_get_expr(p.polqual, p.polrelid) LIKE '%app.tenant_id%'
            AND pg_get_expr(p.polwithcheck, p.polrelid) LIKE '%app.tenant_id%') AS policies
       FROM pg_class AS c
       JOIN pg_namespace AS n ON n.oid = c.relnamespace
       JOIN pg_attribute AS col ON col.attrelid = c.oid AND col.attname = 'org_id' AND NOT col.attisdropped
       WHERE n.nspname = 'public' AND c.relkind = 'r'
       ORDER BY 1`,
    );

    // 8 platform tables and 10 property tables; every one is in the test helper's list.
    expect(tables.map((t) => t.table).sort()).toEqual([...COMPANY_TABLES].sort());
    for (const t of tables) expect(t, String(t.table)).toMatchObject({ enabled: true, forced: true, policies: 1 });
  });

  it("stockroom_app has no way around RLS: no BYPASSRLS, no unsafe views, and only the two billing lookups as definer functions", async () => {
    const [role] = await ownerQuery("SELECT rolbypassrls, rolsuper, rolcreaterole FROM pg_roles WHERE rolname = 'stockroom_app'");
    const definerFunctions = await ownerQuery(
      `SELECT p.proname, pg_get_function_result(p.oid) AS returns FROM pg_proc AS p JOIN pg_namespace AS n ON n.oid = p.pronamespace
       WHERE p.prosecdef AND n.nspname = 'public' AND has_function_privilege('stockroom_app', p.oid, 'EXECUTE')`,
    );
    const unsafeViews = await ownerQuery(
      `SELECT c.relname FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind IN ('v', 'm')
         AND has_table_privilege('stockroom_app', c.oid, 'SELECT')
         AND (c.relkind = 'm' OR NOT coalesce(c.reloptions @> ARRAY['security_invoker=true'], false))`,
    );

    expect(role).toEqual({ rolbypassrls: false, rolsuper: false, rolcreaterole: false });
    expect(definerFunctions.sort((x, y) => String(x.proname).localeCompare(String(y.proname)))).toEqual([
      { proname: "billing_company_for_session", returns: "text" },
      { proname: "billing_company_for_subscription", returns: "text" },
    ]);
    expect(unsafeViews).toEqual([]);
  });
});

describe("layer 2, the code: each tool's SQL filters by company on its own", () => {
  /** The same work, once with RLS bypassed (the owner) and once under RLS: equal unless a WHERE is missing. */
  async function sameWithoutRls<T>(work: (query: Query) => Promise<T>) {
    const [withoutRls, underRls] = await Promise.all([asOwner(work), asCompany(a.orgId, work)]);
    expect(withoutRls).toEqual(underRls);
    return withoutRls;
  }
  const thisMonth = () => today().slice(0, 7);

  it("list_properties", async () => {
    await sameWithoutRls((q) => listProperties(q, a.orgId));
  });
  it("list_units (all, and vacant only)", async () => {
    await sameWithoutRls((q) => listUnits(q, a.orgId));
    await sameWithoutRls((q) => listUnits(q, a.orgId, { vacantOnly: true }));
  });
  it("list_tenants (everyone, and B's marker name)", async () => {
    await sameWithoutRls((q) => listRenters(q, a.orgId, null, 100));
    expect(await sameWithoutRls((q) => listRenters(q, a.orgId, MARKER, 100))).toEqual([]);
  });
  it("rent_roll and arrears", async () => {
    await sameWithoutRls((q) => rentRoll(q, a.orgId, thisMonth(), today(), 3));
    await sameWithoutRls((q) => arrears(q, a.orgId, today(), 3, 100));
  });
  it("list_tickets", async () => {
    await sameWithoutRls((q) => listTickets(q, a.orgId, null, 100));
  });
  it.each(PANEL_NAMES)("portfolio_dashboard panel %s", async (panel) => {
    await sameWithoutRls((q) => buildPanel(panel, { orgId: a.orgId, today: today(), graceDays: 3, limit: 50 }, q));
  });
  it("B's lease, invoice and ticket, fetched by ID as A, are not found even without RLS", async () => {
    expect(await sameWithoutRls((q) => getLease(q, a.orgId, bIds.lease))).toBeNull();
    expect(await sameWithoutRls((q) => getInvoice(q, a.orgId, bIds.invoice))).toBeNull();
    expect(await sameWithoutRls((q) => getTicket(q, a.orgId, bIds.ticket))).toBeNull();
  });
});

describe("layer 3, the tools: end to end over MCP as company A", () => {
  const calls: [string, Record<string, unknown>][] = [
    ["list_properties", {}],
    ["list_units", {}],
    ["list_tenants", { limit: 100 }],
    ["rent_roll", {}],
    ["list_tickets", { limit: 100 }],
    ["portfolio_dashboard", { panels: ["kpis", "arrears", "open_tickets", "leases_ending", "occupancy_by_property", "vacant_units"] }],
    ["portfolio_dashboard", { panels: ["collections_trend"] }],
    ["list_recent_events", {}],
    ["get_company_settings", {}],
    ["list_my_companies", {}],
    ["get_my_plan", {}],
  ];

  it.each(calls)("%s %j never shows company B's marker", async (tool, args) => {
    const response = await mcpAs(a.token).tool(tool, args);

    expect(response.result?.isError).not.toBe(true);
    expect(JSON.stringify(response)).not.toContain(MARKER);
  });

  it("B's rows by ID are 'not found' for A, exactly like rows that don't exist", async () => {
    const asA = mcpAs(a.token);
    const pairs: [string, string, Record<string, unknown>, Record<string, unknown>][] = [
      ["get_lease", "lease", { lease_id: bIds.lease }, { lease_id: 99_999_999 }],
      ["get_ticket", "ticket", { ticket_id: bIds.ticket }, { ticket_id: 99_999_999 }],
      ["get_reminder_status", "invoice", { invoice_id: bIds.invoice }, { invoice_id: 99_999_999 }],
    ];
    for (const [tool, , theirs, none] of pairs) {
      const [r1, r2] = await Promise.all([asA.tool(tool, theirs), asA.tool(tool, none)]);
      const strip = (r: typeof r1, args: Record<string, unknown>) => r.result?.content?.[0]?.text?.replace(String(Object.values(args)[0]), "<id>");
      expect(r1.result?.isError, tool).toBe(true);
      expect(strip(r1, theirs), tool).toBe(strip(r2, none));
    }
  });

  it("A can't pay B's invoice or void it", async () => {
    const asA = mcpAs(a.token);
    const pay = await asA.tool("record_payment", { invoice_id: bIds.invoice, amount: 1, method: "cash" });
    const voided = await asA.tool("void_invoice", { invoice_id: bIds.invoice, reason: "test" });

    expect(pay.result?.isError).toBe(true);
    expect(voided.result?.isError).toBe(true);
    expect(await ownerQuery("SELECT status FROM rent_invoices WHERE org_id = $1 AND invoice_id = $2", [b.orgId, bIds.invoice])).toEqual([{ status: "issued" }]);
    expect(await ownerQuery("SELECT 1 FROM payments WHERE invoice_id = $1 AND org_id <> $2", [bIds.invoice, b.orgId])).toEqual([]);
  });

  it("A sees its own data through the tools (a tool outside forTenant would see none)", async () => {
    const asA = mcpAs(a.token);
    const [props, units, roll] = await Promise.all([asA.tool("list_properties"), asA.tool("list_units"), asA.tool("rent_roll")]);

    expect((props.result?.structuredContent?.properties as unknown[]).length).toBe(2);
    expect((units.result?.structuredContent?.units as unknown[]).length).toBe(12);
    expect((roll.result?.structuredContent?.rows as unknown[]).length).toBe(10);
  });
});
