import type { Query } from "./postgres";

/** The company that owns the sample data loaded by the migrations (in the shared database). */
export const DEMO_ORG_ID = "demo";

export type CopyResult = "copied" | "already-has-data";

/** The demo company's tables, parents before children, with the columns to copy (org_id aside). */
const DEMO_TABLES = [
  {
    table: "staging.flat_sales",
    columns: ["order_ref", "order_date", "customer_name", "customer_email", "customer_city",
      "product_name", "category", "unit_price", "quantity"],
    orderBy: "row_no",
  },
  { table: "categories", columns: ["category_id", "name"], orderBy: "category_id" },
  {
    table: "products",
    columns: ["product_id", "category_id", "name", "list_price", "sku", "description",
      "description_embedding", "embedding_model"],
    orderBy: "product_id",
  },
  { table: "customers", columns: ["customer_id", "name", "email", "city"], orderBy: "customer_id" },
  { table: "orders", columns: ["order_id", "order_ref", "customer_id", "order_date"], orderBy: "order_id" },
  {
    table: "order_items",
    columns: ["order_id", "line_no", "product_id", "quantity", "unit_price"],
    orderBy: "order_id, line_no",
  },
] as const;

async function hasData(query: Query, orgId: string): Promise<boolean> {
  const [existing] = await query("SELECT 1 FROM customers WHERE org_id = $1 LIMIT 1", [orgId]);
  return existing !== undefined;
}

/**
 * Copies the demo company's spreadsheet and normalized sales into another
 * company IN THE SAME DATABASE (a shared-tier company). IDs are kept: they
 * can't clash, because every key includes org_id.
 *
 * Run it inside one transaction (withTransaction) as the owner role. Used by
 * `yarn db:seed` and the tests; never by a tool, because no tool takes a
 * company ID.
 */
export async function copyDemoCompany(query: Query, orgId: string): Promise<CopyResult> {
  if (orgId === DEMO_ORG_ID) throw new Error("Refusing to copy the demo company onto itself");
  if (await hasData(query, orgId)) return "already-has-data";
  for (const { table, columns, orderBy } of DEMO_TABLES) {
    const list = columns.join(", ");
    await query(
      `INSERT INTO ${table} (org_id, ${list}) SELECT $1, ${list} FROM ${table} WHERE org_id = $2 ORDER BY ${orderBy}`,
      [orgId, DEMO_ORG_ID],
    );
  }
  return "copied";
}

/**
 * The same copy for an enterprise company, whose rows live in its OWN
 * database: read the demo rows from the shared database, write them into the
 * dedicated one. The rows travel as JSON built by Postgres itself, so dates
 * and prices keep their exact text.
 */
export async function copyDemoCompanyAcross(
  shared: Query,
  dedicated: Query,
  orgId: string,
): Promise<CopyResult> {
  if (orgId === DEMO_ORG_ID) throw new Error("Refusing to copy the demo company onto itself");
  if (await hasData(dedicated, orgId)) return "already-has-data";
  for (const { table, columns, orderBy } of DEMO_TABLES) {
    const list = columns.join(", ");
    const [batch] = await shared<{ rows: unknown[] }>(
      `SELECT coalesce(json_agg(t), '[]'::json) AS rows
       FROM (SELECT ${list} FROM ${table} WHERE org_id = $1 ORDER BY ${orderBy}) AS t`,
      [DEMO_ORG_ID],
    );
    await dedicated(
      `INSERT INTO ${table} (org_id, ${list})
       SELECT $1, ${list} FROM json_populate_recordset(NULL::${table}, $2::json)`,
      [orgId, JSON.stringify(batch?.rows ?? [])],
    );
  }
  return "copied";
}
