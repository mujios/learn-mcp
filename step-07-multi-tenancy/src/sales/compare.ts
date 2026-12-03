import type { Query } from "../db/postgres";
import type { Row } from "./questions";

/**
 * Each comparison asks one question of the old flat spreadsheet
 * (staging.flat_sales) and of the normalized tables, both for the caller's
 * company only, and explains what the difference shows. $1 is always the
 * caller's company.
 */
type ComparisonDefinition = {
  title: string;
  anomaly: string;
  flat: string;
  normalized: string;
};

export const COMPARISONS = {
  customer_cities: {
    title: "Where is each customer?",
    anomaly:
      "Update anomaly. The spreadsheet repeats the customer's city and email on every " +
      "row, so one typo gives a customer two cities, and different capitalisation makes " +
      "one email look like two. In 3NF the city and email are stored once, in customers.",
    flat: `SELECT min(customer_name) AS customer,
             string_agg(DISTINCT customer_city, ', ') AS cities,
             string_agg(DISTINCT customer_email, ', ') AS email_spellings,
             count(*)::int AS rows
           FROM staging.flat_sales WHERE org_id = $1
           GROUP BY lower(customer_email)
           HAVING count(DISTINCT customer_city) > 1 OR count(DISTINCT customer_email) > 1
           ORDER BY customer`,
    normalized: `SELECT c.name AS customer, c.city, c.email
           FROM customers AS c
           WHERE c.org_id = $1 AND c.email IN (
             SELECT lower(customer_email) FROM staging.flat_sales WHERE org_id = $1
             GROUP BY lower(customer_email)
             HAVING count(DISTINCT customer_city) > 1 OR count(DISTINCT customer_email) > 1)
           ORDER BY customer`,
  },
  product_categories: {
    title: "Which category is each product in?",
    anomaly:
      "Update anomaly. The category is typed on every order line, so the same product " +
      "is filed under two categories, and category totals depend on which rows you " +
      "count. In 3NF a product has one category_id, so it is in exactly one category.",
    flat: `SELECT product_name AS product, string_agg(DISTINCT category, ', ') AS categories,
             count(*)::int AS rows
           FROM staging.flat_sales WHERE org_id = $1 AND product_name NOT LIKE '%;%'
           GROUP BY product_name HAVING count(DISTINCT category) > 1
           ORDER BY product`,
    normalized: `SELECT p.name AS product, c.name AS category
           FROM products AS p
           JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
           WHERE p.org_id = $1 AND p.name IN (
             SELECT product_name FROM staging.flat_sales
             WHERE org_id = $1 AND product_name NOT LIKE '%;%'
             GROUP BY product_name HAVING count(DISTINCT category) > 1)
           ORDER BY product`,
  },
  product_prices: {
    title: "What does each product cost?",
    anomaly:
      "The spreadsheet has no single answer: a product's price is whatever each row " +
      "says. In 3NF the catalog price is stored once (products.list_price), and the " +
      "price paid is kept on each order line on purpose, because a past sale must " +
      "keep the price it was sold at.",
    flat: `SELECT product_name AS product, string_agg(DISTINCT unit_price, ', ') AS prices_seen,
             count(*)::int AS rows
           FROM staging.flat_sales WHERE org_id = $1 AND product_name NOT LIKE '%;%'
           GROUP BY product_name HAVING count(DISTINCT unit_price) > 1
           ORDER BY product LIMIT 10`,
    normalized: `SELECT p.name AS product, p.list_price::float8 AS list_price,
             string_agg(DISTINCT i.unit_price::text, ', ') AS prices_paid_on_orders
           FROM products AS p
           JOIN order_items AS i ON i.org_id = p.org_id AND i.product_id = p.product_id
           WHERE p.org_id = $1
           GROUP BY p.product_id, p.name, p.list_price HAVING count(DISTINCT i.unit_price) > 1
           ORDER BY product LIMIT 10`,
  },
  total_revenue: {
    title: "What was the total revenue?",
    anomaly:
      "1NF violation. Rows that squeeze several products into one cell ('2; 5') can't " +
      "be multiplied or summed, so a total over the spreadsheet silently skips them and " +
      "comes out too low. In 1NF every cell holds one typed value, so every line counts.",
    flat: `SELECT round(sum(unit_price::numeric * quantity::int)
               FILTER (WHERE unit_price ~ '^[0-9]+(\\.[0-9]+)?$' AND quantity ~ '^[0-9]+$'), 2)::float8
               AS revenue_from_readable_rows,
             count(*) FILTER (WHERE NOT (unit_price ~ '^[0-9]+(\\.[0-9]+)?$' AND quantity ~ '^[0-9]+$'))::int
               AS rows_skipped_with_several_values
           FROM staging.flat_sales WHERE org_id = $1`,
    normalized: `SELECT round(sum(quantity * unit_price), 2)::float8 AS revenue,
             count(*)::int AS order_lines
           FROM order_items WHERE org_id = $1`,
  },
} as const satisfies Record<string, ComparisonDefinition>;

export type ComparisonName = keyof typeof COMPARISONS;
export const COMPARISON_NAMES = Object.keys(COMPARISONS) as [ComparisonName, ...ComparisonName[]];

export type Comparison = { title: string; anomaly: string; flat: Row[]; normalized: Row[] };

export async function compareDesigns(query: Query, orgId: string, name: ComparisonName): Promise<Comparison> {
  const { title, anomaly, flat, normalized } = COMPARISONS[name];
  const [flatRows, normalizedRows] = await Promise.all([
    query(flat, [orgId]),
    query(normalized, [orgId]),
  ]);
  return { title, anomaly, flat: flatRows as Row[], normalized: normalizedRows as Row[] };
}
