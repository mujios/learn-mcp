import { env } from "cloudflare:workers";
import { type Sql, createSql } from "../src/db/client";
import { DEMO_ORG_ID, copyDemoCompany } from "../src/db/demo";

/** The Neon dev branch, straight, for setting up and checking test data. */
export const testSql: Sql = createSql(env.DATABASE_URL);

/** Gives a test company the demo sales. */
export async function seedCompany(orgId: string): Promise<void> {
  await copyDemoCompany(testSql, orgId);
}

/** Deletes everything a test company owns, children first. Never the demo company. */
export async function deleteCompanies(orgIds: string[]): Promise<void> {
  const ids = orgIds.filter((id) => id !== DEMO_ORG_ID);
  if (ids.length === 0) return;
  await testSql.transaction([
    testSql.query("DELETE FROM order_items WHERE org_id = ANY($1)", [ids]),
    testSql.query("DELETE FROM orders WHERE org_id = ANY($1)", [ids]),
    testSql.query("DELETE FROM customers WHERE org_id = ANY($1)", [ids]),
    testSql.query("DELETE FROM products WHERE org_id = ANY($1)", [ids]),
    testSql.query("DELETE FROM categories WHERE org_id = ANY($1)", [ids]),
    testSql.query("DELETE FROM staging.flat_sales WHERE org_id = ANY($1)", [ids]),
  ]);
}
