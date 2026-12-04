/**
 * What the order form needs to offer: the company's customers and products.
 * Runs inside the company's transaction (RLS on) and filters by org_id too.
 */
import type { Query } from "../db/postgres";

/** Enough for a small distributor; a bigger catalog would page or search. */
export const CATALOG_MAX = 200;

export type CatalogCustomer = { name: string; email: string; city: string };
export type CatalogProduct = { name: string; sku: string | null; category: string; list_price: number };

export async function readCatalog(
  query: Query,
  orgId: string,
): Promise<{ customers: CatalogCustomer[]; products: CatalogProduct[] }> {
  const customers = await query<CatalogCustomer>(
    "SELECT name, email, city FROM customers WHERE org_id = $1 ORDER BY name LIMIT $2",
    [orgId, CATALOG_MAX],
  );
  const products = await query<CatalogProduct>(
    `SELECT p.name, p.sku, c.name AS category, p.list_price::float8 AS list_price
     FROM products AS p
     JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
     WHERE p.org_id = $1 ORDER BY c.name, p.name LIMIT $2`,
    [orgId, CATALOG_MAX],
  );
  return { customers, products };
}
