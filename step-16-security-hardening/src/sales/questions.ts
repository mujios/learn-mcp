import type { Query } from "../db/postgres";

/**
 * The business questions the model may ask, each a fixed SQL statement we
 * wrote and reviewed. The model picks a question by name and may narrow it
 * with a date range and a row limit; it never writes or changes SQL.
 *
 * Every statement takes the same four parameters:
 *   $1  the caller's company (org_id), always from the verified token
 *   $2  from date, or NULL for the beginning
 *   $3  to date, or NULL for the end
 *   $4  the most rows to return
 */

/** Orders in the caller's company, within the requested dates. */
const IN_PERIOD = `o.org_id = $1
  AND ($2::date IS NULL OR o.order_date >= $2::date)
  AND ($3::date IS NULL OR o.order_date <= $3::date)`;

/** Joins an order to its lines. org_id is in the join: keys include the company. */
const ORDER_LINES = `orders AS o
  JOIN order_items AS i ON i.org_id = o.org_id AND i.order_id = o.order_id`;

const REVENUE = "round(sum(i.quantity * i.unit_price), 2)::float8";

/** Month-by-month answers are never cut short by a small limit: up to two years show. */
const MONTHS_LIMIT = "LIMIT greatest($4::int, 24)";

type QuestionDefinition = { title: string; sql: string };

export const QUESTIONS = {
  monthly_revenue: {
    title: "Revenue by month",
    sql: `SELECT to_char(o.order_date, 'YYYY-MM') AS month,
            count(DISTINCT o.order_id)::int AS orders, ${REVENUE} AS revenue
          FROM ${ORDER_LINES} WHERE ${IN_PERIOD}
          GROUP BY 1 ORDER BY 1 ${MONTHS_LIMIT}`,
  },
  top_products: {
    title: "Best-selling products by revenue",
    sql: `SELECT p.name AS product, c.name AS category,
            sum(i.quantity)::int AS units, ${REVENUE} AS revenue
          FROM ${ORDER_LINES}
          JOIN products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
          JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
          WHERE ${IN_PERIOD}
          GROUP BY p.product_id, p.name, c.name ORDER BY revenue DESC, product LIMIT $4`,
  },
  best_customers: {
    title: "Best customers by revenue",
    sql: `SELECT cu.name AS customer, cu.city,
            count(DISTINCT o.order_id)::int AS orders, ${REVENUE} AS revenue
          FROM ${ORDER_LINES}
          JOIN customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
          WHERE ${IN_PERIOD}
          GROUP BY cu.customer_id, cu.name, cu.city ORDER BY revenue DESC, customer LIMIT $4`,
  },
  revenue_by_category: {
    title: "Revenue by product category",
    sql: `SELECT c.name AS category, sum(i.quantity)::int AS units, ${REVENUE} AS revenue
          FROM ${ORDER_LINES}
          JOIN products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
          JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
          WHERE ${IN_PERIOD}
          GROUP BY c.category_id, c.name ORDER BY revenue DESC, category LIMIT $4`,
  },
  revenue_by_city: {
    title: "Revenue by customer city",
    sql: `SELECT cu.city, count(DISTINCT cu.customer_id)::int AS customers,
            count(DISTINCT o.order_id)::int AS orders, ${REVENUE} AS revenue
          FROM ${ORDER_LINES}
          JOIN customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
          WHERE ${IN_PERIOD}
          GROUP BY cu.city ORDER BY revenue DESC, city LIMIT $4`,
  },
  average_order_value: {
    title: "Average order value by month",
    sql: `SELECT to_char(o.order_date, 'YYYY-MM') AS month,
            count(DISTINCT o.order_id)::int AS orders,
            round(sum(i.quantity * i.unit_price) / count(DISTINCT o.order_id), 2)::float8
              AS average_order_value
          FROM ${ORDER_LINES} WHERE ${IN_PERIOD}
          GROUP BY 1 ORDER BY 1 ${MONTHS_LIMIT}`,
  },
  repeat_customers: {
    title: "Customers who ordered more than once",
    sql: `SELECT cu.name AS customer, cu.city, count(*)::int AS orders,
            min(o.order_date)::text AS first_order, max(o.order_date)::text AS last_order
          FROM orders AS o
          JOIN customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
          WHERE ${IN_PERIOD}
          GROUP BY cu.customer_id, cu.name, cu.city HAVING count(*) > 1
          ORDER BY orders DESC, customer LIMIT $4`,
  },
  slow_movers: {
    title: "Slowest-selling products (fewest units, including none)",
    sql: `SELECT p.name AS product, c.name AS category,
            coalesce(sum(s.quantity), 0)::int AS units,
            round(coalesce(sum(s.quantity * s.unit_price), 0), 2)::float8 AS revenue
          FROM products AS p
          JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
          LEFT JOIN (
            SELECT i.product_id, i.quantity, i.unit_price FROM ${ORDER_LINES} WHERE ${IN_PERIOD}
          ) AS s ON s.product_id = p.product_id
          WHERE p.org_id = $1
          GROUP BY p.product_id, p.name, c.name ORDER BY units, product LIMIT $4`,
  },
  largest_orders: {
    title: "Largest orders by value",
    sql: `SELECT o.order_ref, o.order_date::text AS order_date, cu.name AS customer,
            count(*)::int AS lines, ${REVENUE} AS total
          FROM ${ORDER_LINES}
          JOIN customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
          WHERE ${IN_PERIOD}
          GROUP BY o.order_id, o.order_ref, o.order_date, cu.name
          ORDER BY total DESC, o.order_ref LIMIT $4`,
  },
  lapsed_customers: {
    title: "Customers with no order in the last 60 days of the period",
    sql: `WITH period_end AS (
            SELECT coalesce($3::date, (SELECT max(order_date) FROM orders WHERE org_id = $1)) AS day
          ), last_orders AS (
            SELECT cu.name AS customer, cu.city, max(o.order_date) AS last_order
            FROM orders AS o
            JOIN customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
            WHERE ${IN_PERIOD}
            GROUP BY cu.customer_id, cu.name, cu.city
          )
          SELECT l.customer, l.city, l.last_order::text AS last_order,
            (p.day - l.last_order)::int AS days_since_last_order
          FROM last_orders AS l CROSS JOIN period_end AS p
          WHERE p.day - l.last_order > 60
          ORDER BY days_since_last_order DESC, l.customer LIMIT $4`,
  },
} as const satisfies Record<string, QuestionDefinition>;

export type QuestionName = keyof typeof QUESTIONS;
export const QUESTION_NAMES = Object.keys(QUESTIONS) as [QuestionName, ...QuestionName[]];

export type Cell = string | number | null;
export type Row = Record<string, Cell>;

export type QuestionInput = {
  orgId: string;
  question: QuestionName;
  from: string | null;
  to: string | null;
  limit: number;
};

export async function answerQuestion(query: Query, input: QuestionInput): Promise<Row[]> {
  const { sql: statement } = QUESTIONS[input.question];
  return (await query(statement, [input.orgId, input.from, input.to, input.limit])) as Row[];
}
