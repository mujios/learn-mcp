import type { Sql } from "./client";

/** The company that owns the sample data loaded by the migrations. */
export const DEMO_ORG_ID = "demo";

export type CopyResult = "copied" | "already-has-data";

/**
 * Copies the demo company's spreadsheet and normalized sales into another
 * company, so a real signed-in account has data to ask about. The IDs are
 * kept: they can't clash, because every key includes org_id.
 *
 * Used by `yarn db:seed` and by the tests. Never exposed as a tool: no tool
 * takes a company ID.
 */
export async function copyDemoCompany(sql: Sql, orgId: string): Promise<CopyResult> {
  if (orgId === DEMO_ORG_ID) throw new Error("Refusing to copy the demo company onto itself");
  const [existing] = await sql.query("SELECT 1 FROM customers WHERE org_id = $1 LIMIT 1", [orgId]);
  if (existing !== undefined) return "already-has-data";

  const from = DEMO_ORG_ID;
  // One transaction: the company gets all of it or none of it.
  await sql.transaction([
    sql.query(
      `INSERT INTO staging.flat_sales (org_id, order_ref, order_date, customer_name, customer_email,
         customer_city, product_name, category, unit_price, quantity)
       SELECT $1, order_ref, order_date, customer_name, customer_email, customer_city,
         product_name, category, unit_price, quantity
       FROM staging.flat_sales WHERE org_id = $2 ORDER BY row_no`,
      [orgId, from],
    ),
    sql.query(
      `INSERT INTO categories (org_id, category_id, name)
       SELECT $1, category_id, name FROM categories WHERE org_id = $2`,
      [orgId, from],
    ),
    sql.query(
      `INSERT INTO products (org_id, product_id, category_id, name, list_price)
       SELECT $1, product_id, category_id, name, list_price FROM products WHERE org_id = $2`,
      [orgId, from],
    ),
    sql.query(
      `INSERT INTO customers (org_id, customer_id, name, email, city)
       SELECT $1, customer_id, name, email, city FROM customers WHERE org_id = $2`,
      [orgId, from],
    ),
    sql.query(
      `INSERT INTO orders (org_id, order_id, order_ref, customer_id, order_date)
       SELECT $1, order_id, order_ref, customer_id, order_date FROM orders WHERE org_id = $2`,
      [orgId, from],
    ),
    sql.query(
      `INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
       SELECT $1, order_id, line_no, product_id, quantity, unit_price
       FROM order_items WHERE org_id = $2`,
      [orgId, from],
    ),
  ]);
  return "copied";
}
