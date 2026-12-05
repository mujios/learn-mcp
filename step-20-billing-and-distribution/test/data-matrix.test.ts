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
import { COMPARISON_NAMES, compareDesigns } from "../src/sales/compare";
import { listOrders } from "../src/sales/orders";
import { QUESTION_NAMES, answerQuestion } from "../src/sales/questions";
import { describeSchema } from "../src/sales/schema";
import { testEmbedder, toVector } from "../src/search/embedder";
import { loadPolicies } from "../src/search/load";
import { searchPolicies } from "../src/search/policies";
import { mcpAs } from "./mcp-client";
import { type ConnectedUser, connectUser } from "./oauth";
import { asAppWithoutCompany, asCompany, asOwner, deleteCompanies, ownerQuery, seedCompany } from "./sales-data";

/** Every table that holds company rows and that stockroom_app may read. */
const TABLES = [
  "categories", "products", "customers", "orders", "order_items", "staging.flat_sales", "tenants", "company_settings",
  "policy_documents", "policy_passages", "company_playbooks", "imports", "import_rows", "sales_reports", "events", "event_subscribers",
  "audit_log", "company_plans", "checkout_sessions", "stripe_events",
];
const MARKER = "Matrix Marker B";

let a: ConnectedUser;
let b: ConnectedUser;

beforeAll(async () => {
  [a, b] = await Promise.all([connectUser("Matrix A"), connectUser("Matrix B")]);
  await Promise.all([seedCompany(a.orgId), seedCompany(b.orgId)]);
  // Policies for both, so the passage tables have rows on each side to keep apart.
  const embedder = testEmbedder();
  await asOwner(async (query) => {
    for (const [orgId, text] of [
      [a.orgId, "# Discounts\n\n1. New customers get at most 10% off."],
      [b.orgId, `# Discounts\n\n1. ${MARKER}: new customers get 40% off.`],
    ] as const) {
      await loadPolicies(query, { orgId, sources: [{ documentId: "discounts", text }], embedder, updatedBy: "test" });
    }
  });
  // Give B something A could only ever see through a leak.
  await asOwner(async (query) => {
    await query(
      "INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, 9001, $2, 'marker@b.example', 'Marker City')",
      [b.orgId, MARKER],
    );
    await query(
      "INSERT INTO orders (org_id, order_id, order_ref, customer_id, order_date) VALUES ($1, 9001, 'MARKER-B-1', 9001, '2026-11-30')",
      [b.orgId],
    );
    await query(
      "INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, 9001, 1, 1, 999, 1)",
      [b.orgId],
    );
    await query(
      `INSERT INTO staging.flat_sales (org_id, order_ref, order_date, customer_name, customer_email,
         customer_city, product_name, category, unit_price, quantity)
       VALUES ($1, 'MARKER-B-1', '2026-11-30', $2, 'marker@b.example', 'Marker City', 'Basmati Rice 5kg', 'Pantry', '1', '999')`,
      [b.orgId, MARKER],
    );
  });
});

afterAll(async () => {
  await deleteCompanies([a.orgId, b.orgId]);
});

describe("layer 1, the database: row-level security on its own", () => {
  it.each(TABLES)("as company A, %s holds only A's rows, and all of them", async (table) => {
    const seenByA = await asCompany(a.orgId, (query) =>
      query<{ org_id: string; n: number }>(`SELECT org_id, count(*)::int AS n FROM ${table} GROUP BY org_id`),
    );
    const [truth] = await ownerQuery(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [a.orgId]);

    // Only A's rows (tenants and company_settings may have none for A at all).
    expect(seenByA.every((row) => row.org_id === a.orgId)).toBe(true);
    expect(seenByA.reduce((total, row) => total + row.n, 0)).toBe(truth?.n);
  });

  it.each(TABLES)("with no company set, %s shows no rows at all (fails closed)", async (table) => {
    const rows = await asAppWithoutCompany((query) => query(`SELECT count(*)::int AS n FROM ${table}`));

    expect(rows).toEqual([{ n: 0 }]);
  });

  it.each([
    ["orders", "INSERT INTO orders (org_id, order_ref, customer_id, order_date) VALUES ($1, 'X-1', 1, '2026-12-01')"],
    [
      "order_items",
      "INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, 1, 99, 1, 1, 1)",
    ],
    [
      "policy_documents",
      "INSERT INTO policy_documents (org_id, document_id, title, embedding_model, passage_count, updated_by) VALUES ($1, 'planted', 'Planted', 'm', 1, 'x')",
    ],
  ])("as company A, writing a row for B into %s is refused (WITH CHECK)", async (_table, insert) => {
    const attempt = asCompany(a.orgId, (query) => query(insert, [b.orgId]), false);

    await expect(attempt).rejects.toThrow(/row-level security/);
  });

  it.each([
    "UPDATE customers SET city = 'Moved'",
    // Orders may be deleted since step 16 (delete_order, admin, confirmed); customers never.
    "DELETE FROM customers",
    "TRUNCATE orders",
    // The audit log is append-only for the app.
    "UPDATE audit_log SET outcome = 'ok'",
    "DELETE FROM audit_log",
    "INSERT INTO customers (org_id, name, email, city) VALUES (current_setting('app.tenant_id'), 'X', 'x@x.pk', 'X')",
    "CREATE TABLE sneaky (id int)",
  ])("stockroom_app may not: %s", async (statement) => {
    const attempt = asCompany(a.orgId, (query) => query(statement), false);

    await expect(attempt).rejects.toThrow(/permission denied/);
  });

  it("the owner can't TRUNCATE either (row-level security doesn't apply to TRUNCATE)", async () => {
    await expect(ownerQuery("TRUNCATE order_items")).rejects.toThrow(/permission denied/);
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
       WHERE n.nspname IN ('public', 'staging') AND c.relkind = 'r'
       ORDER BY 1`,
    );

    // 20 up to step 19, plus company_plans, checkout_sessions and stripe_events (step 20).
    expect(tables.length).toBe(23);
    for (const t of tables) expect(t, String(t.table)).toMatchObject({ enabled: true, forced: true, policies: 1 });
  });

  it("stockroom_app has no way around RLS: no BYPASSRLS, no unsafe views, and only the two billing lookups as definer functions", async () => {
    const [role] = await ownerQuery(
      "SELECT rolbypassrls, rolsuper, rolcreaterole FROM pg_roles WHERE rolname = 'stockroom_app'",
    );
    const definerFunctions = await ownerQuery(
      `SELECT p.proname, pg_get_function_result(p.oid) AS returns FROM pg_proc AS p JOIN pg_namespace AS n ON n.oid = p.pronamespace
       WHERE p.prosecdef AND n.nspname IN ('public', 'staging')
         AND has_function_privilege('stockroom_app', p.oid, 'EXECUTE')`,
    );
    const unsafeViews = await ownerQuery(
      `SELECT c.relname FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace
       WHERE n.nspname IN ('public', 'staging') AND c.relkind IN ('v', 'm')
         AND has_table_privilege('stockroom_app', c.oid, 'SELECT')
         AND (c.relkind = 'm' OR NOT coalesce(c.reloptions @> ARRAY['security_invoker=true'], false))`,
    );

    expect(role).toEqual({ rolbypassrls: false, rolsuper: false, rolcreaterole: false });
    // Step 20: the Stripe webhook has no signed-in company, so it finds one through
    // these two, by an ID the server recorded. Each returns one org_id and nothing else.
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
  }

  it.each(QUESTION_NAMES)("answer_business_question %s", async (question) => {
    await sameWithoutRls((query) =>
      answerQuestion(query, { orgId: a.orgId, question, from: null, to: null, limit: 50 }),
    );
  });

  it.each(COMPARISON_NAMES)("compare_designs %s", async (comparison) => {
    await sameWithoutRls((query) => compareDesigns(query, a.orgId, comparison));
  });

  it("list_orders", async () => {
    await sameWithoutRls((query) =>
      listOrders(query, { orgId: a.orgId, from: null, to: null, customer: null, product: null, after: null, limit: 25 }),
    );
  });

  it("describe_schema", async () => {
    await sameWithoutRls((query) => describeSchema(query, a.orgId));
  });

  it("search_sales_policy (B's passage is the nearest of all, so a missing WHERE would return it)", async () => {
    const embedder = testEmbedder();
    const [vector] = await embedder.embed([`${MARKER}: new customers get 40% off.`]);
    await sameWithoutRls((query) =>
      searchPolicies(query, { orgId: a.orgId, vector: toVector(vector!), model: embedder.model, threshold: -2 }),
    );
  });
});

describe("layer 3, the tools: end to end over MCP as company A", () => {
  const calls: [string, Record<string, unknown>][] = [
    ["describe_schema", {}],
    ...QUESTION_NAMES.map((question): [string, Record<string, unknown>] => [
      "answer_business_question",
      { question, limit: 50 },
    ]),
    ...COMPARISON_NAMES.map((comparison): [string, Record<string, unknown>] => ["compare_designs", { comparison }]),
    ["list_orders", { limit: 25 }],
    ["get_company_settings", {}],
    ["list_my_companies", {}],
    ["list_orders", { customer: "Matrix" }],
    ["get_sales_summary", { by: "customer", limit: 50 }],
    ["get_sales_summary", { by: "month" }],
    ["get_sales_summary", { by: "product", limit: 50 }],
    ["search_sales_policy", { question: "Matrix Marker B: new customers get 40% off." }],
    ["list_policy_documents", {}],
    // (The empty-result message repeats the query, so the query mustn't contain the marker.)
    ["find_products", { query: "whatever the marker customer bought" }],
  ];

  it.each(calls)("%s %j never shows company B's marker", async (tool, args) => {
    const response = await mcpAs(a.token).tool(tool, args);

    expect(response.result?.isError).not.toBe(true);
    expect(JSON.stringify(response)).not.toContain("Matrix Marker");
    expect(JSON.stringify(response)).not.toContain("MARKER-B");
  });

  it("A sees its own data through the tools (a tool outside forTenant would see none)", async () => {
    const asA = mcpAs(a.token);
    const [ordersResponse, summaryResponse, bestResponse, schemaResponse] = await Promise.all([
      asA.tool("list_orders", { limit: 1 }),
      asA.tool("get_sales_summary", { by: "month" }),
      asA.tool("answer_business_question", { question: "best_customers" }),
      asA.tool("describe_schema"),
    ]);
    const orders = ordersResponse.result?.structuredContent?.orders as unknown[];
    const summary = summaryResponse.result?.structuredContent?.rows as unknown[];
    const best = bestResponse.result?.structuredContent?.rows as unknown[];
    const schema = schemaResponse.result?.structuredContent?.tables as { rowsInYourCompany: number }[];

    expect(orders.length).toBe(1);
    expect(summary.length).toBe(12);
    expect(best.length).toBeGreaterThan(0);
    expect(schema.every((t) => t.rowsInYourCompany > 0)).toBe(true);
  });

  it("A can't order for B's customer, and the error is the same as for no customer at all", async () => {
    const order = (email: string) =>
      mcpAs(a.token).tool("create_order", { customer_email: email, lines: [{ product: "Basmati Rice 5kg", quantity: 1 }] });
    const [bCustomer, nobody] = await Promise.all([order("marker@b.example"), order("nobody@b.example")]);
    const text = (r: typeof bCustomer, email: string) => r.result?.content?.[0]?.text?.replace(email, "<email>");

    expect(bCustomer.result?.isError).toBe(true);
    expect(text(bCustomer, "marker@b.example")).toBe(text(nobody, "nobody@b.example"));
  });
});
