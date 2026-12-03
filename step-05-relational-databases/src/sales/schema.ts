import type { Sql } from "../db/client";

/** The normalized tables, in the order a person would read them. */
export const SALES_TABLES = ["categories", "products", "customers", "orders", "order_items"] as const;
type SalesTable = (typeof SALES_TABLES)[number];

const PURPOSE: Record<SalesTable, string> = {
  categories: "Product groups, such as Beverages or Dairy. One row per category.",
  products: "The catalog: each product once, with its category and today's list price.",
  customers: "Each customer once (one email address), with their current city.",
  orders: "One row per order: who ordered and when.",
  order_items:
    "The lines of each order: product, quantity and the unit price paid on the day " +
    "(a copy kept on purpose, so old orders keep their price when the catalog changes).",
};

const CONSTRAINT_KIND = { p: "primary key", f: "foreign key", u: "unique", c: "check" } as const;
type ConstraintKind = (typeof CONSTRAINT_KIND)[keyof typeof CONSTRAINT_KIND];

export type TableDescription = {
  table: SalesTable;
  purpose: string;
  rowsInYourCompany: number;
  columns: { name: string; type: string; nullable: boolean }[];
  constraints: { kind: ConstraintKind; definition: string }[];
};

/**
 * The design of the sales tables, read from Postgres's own catalog, so it is
 * always the real schema rather than a description that may have drifted.
 * Row counts are for the caller's company only.
 */
export async function describeSchema(sql: Sql, orgId: string): Promise<TableDescription[]> {
  const tables = [...SALES_TABLES];
  const [columns, constraints, [counts]] = await Promise.all([
    sql.query(
      `SELECT table_name, column_name, data_type, is_nullable = 'YES' AS nullable
       FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = ANY($1)
       ORDER BY table_name, ordinal_position`,
      [tables],
    ),
    sql.query(
      `SELECT rel.relname AS table_name, con.contype AS kind, pg_get_constraintdef(con.oid) AS definition
       FROM pg_constraint AS con
       JOIN pg_class AS rel ON rel.oid = con.conrelid
       JOIN pg_namespace AS ns ON ns.oid = rel.relnamespace
       WHERE ns.nspname = 'public' AND rel.relname = ANY($1) AND con.contype IN ('p', 'f', 'u', 'c')
       ORDER BY rel.relname, position(con.contype IN 'pfuc'), con.conname`,
      [tables],
    ),
    sql.query(
      `SELECT
         (SELECT count(*) FROM categories WHERE org_id = $1)::int AS categories,
         (SELECT count(*) FROM products WHERE org_id = $1)::int AS products,
         (SELECT count(*) FROM customers WHERE org_id = $1)::int AS customers,
         (SELECT count(*) FROM orders WHERE org_id = $1)::int AS orders,
         (SELECT count(*) FROM order_items WHERE org_id = $1)::int AS order_items`,
      [orgId],
    ),
  ]);

  return SALES_TABLES.map((table) => ({
    table,
    purpose: PURPOSE[table],
    rowsInYourCompany: Number(counts?.[table] ?? 0),
    columns: columns
      .filter((c) => c.table_name === table)
      .map((c) => ({ name: String(c.column_name), type: String(c.data_type), nullable: Boolean(c.nullable) })),
    constraints: constraints
      .filter((c) => c.table_name === table)
      .map((c) => ({
        kind: CONSTRAINT_KIND[c.kind as keyof typeof CONSTRAINT_KIND],
        definition: String(c.definition),
      })),
  }));
}
