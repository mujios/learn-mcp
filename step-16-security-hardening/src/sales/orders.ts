import { z } from "zod";
import type { Query } from "../db/postgres";

/**
 * Orders: list them a page at a time, and create one. Every statement filters
 * on org_id = $1 itself AND runs inside forTenant, where row-level security
 * filters again: two guards, so one mistake isn't a leak.
 */

// ---------- Listing, with keyset (cursor) pagination ----------

/**
 * Where the next page starts: the last order of this page. Orders are sorted
 * newest first by (order_date, order_ref), so "the next page" is every order
 * that sorts after this pair. Unlike OFFSET, that stays correct and fast when
 * orders are added between pages.
 */
const cursorSchema = z.object({ d: z.iso.date(), r: z.string().min(1).max(40) });
type Cursor = z.infer<typeof cursorSchema>;

/** The cursor is opaque to the model: a base64url token it passes back unchanged. */
export function encodeCursor(cursor: Cursor): string {
  return btoa(JSON.stringify(cursor)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** Returns null for anything that isn't a cursor we made. */
export function decodeCursor(token: string): Cursor | null {
  try {
    const json = atob(token.replaceAll("-", "+").replaceAll("_", "/"));
    const parsed = cursorSchema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Makes a user's text match literally inside ILIKE: % and _ are wildcards there. */
function containsPattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

export type OrderSummary = {
  order_ref: string;
  order_date: string;
  customer: string;
  city: string;
  lines: number;
  total: number;
};

export type ListOrdersInput = {
  orgId: string;
  from: string | null;
  to: string | null;
  customer: string | null;
  product: string | null;
  after: Cursor | null;
  limit: number;
};

export async function listOrders(
  query: Query,
  input: ListOrdersInput,
): Promise<{ orders: OrderSummary[]; nextCursor: string | null }> {
  const rows = await query<OrderSummary>(
    `SELECT o.order_ref, o.order_date::text AS order_date, cu.name AS customer, cu.city,
       count(*)::int AS lines, round(sum(i.quantity * i.unit_price), 2)::float8 AS total
     FROM orders AS o
     JOIN customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
     JOIN order_items AS i ON i.org_id = o.org_id AND i.order_id = o.order_id
     WHERE o.org_id = $1
       AND ($2::date IS NULL OR o.order_date >= $2::date)
       AND ($3::date IS NULL OR o.order_date <= $3::date)
       AND ($4::text IS NULL OR cu.name ILIKE $4)
       AND ($5::text IS NULL OR EXISTS (
         SELECT 1 FROM order_items AS fi
         JOIN products AS p ON p.org_id = fi.org_id AND p.product_id = fi.product_id
         WHERE fi.org_id = o.org_id AND fi.order_id = o.order_id AND p.name ILIKE $5))
       AND ($6::date IS NULL OR (o.order_date, o.order_ref) < ($6::date, $7::text))
     GROUP BY o.order_id, o.order_ref, o.order_date, cu.name, cu.city
     ORDER BY o.order_date DESC, o.order_ref DESC
     LIMIT $8`,
    [
      input.orgId,
      input.from,
      input.to,
      input.customer === null ? null : containsPattern(input.customer),
      input.product === null ? null : containsPattern(input.product),
      input.after?.d ?? null,
      input.after?.r ?? null,
      // One extra row tells us whether there is another page.
      input.limit + 1,
    ],
  );
  const orders = rows.slice(0, input.limit);
  const last = orders.at(-1);
  const nextCursor =
    rows.length > input.limit && last !== undefined
      ? encodeCursor({ d: last.order_date, r: last.order_ref })
      : null;
  return { orders, nextCursor };
}

// ---------- Creating an order, in one transaction ----------

export type NewOrder = {
  orgId: string;
  customerEmail: string;
  orderDate: string;
  lines: { product: string; quantity: number }[];
  /** Free text from the person placing the order (data, never instructions). */
  note?: string | null;
};

export type CreatedOrder = {
  order_ref: string;
  order_date: string;
  customer: string;
  lines: { line_no: number; product: string; quantity: number; unit_price: number; amount: number }[];
  total: number;
};

export type CreateOrderResult =
  | { status: "created"; order: CreatedOrder }
  | { status: "unknown_customer" }
  | { status: "unknown_products"; products: string[] };

/** A readable, unique reference: SO-<date>-<6 random characters>. */
function newOrderRef(orderDate: string): string {
  const random = crypto.getRandomValues(new Uint8Array(4));
  const suffix = Array.from(random, (b) => b.toString(36).padStart(2, "0")).join("").slice(0, 6);
  return `SO-${orderDate.replaceAll("-", "")}-${suffix.toUpperCase()}`;
}

/**
 * Inserts the order and its lines. Call it inside forTenant (not read-only):
 * that transaction makes the order and all its lines appear together or not
 * at all. Each line copies the product's CURRENT list price into unit_price,
 * the copy kept on purpose in step 5, so this sale keeps its price.
 */
export async function createOrder(query: Query, input: NewOrder): Promise<CreateOrderResult> {
  const [customer] = await query<{ customer_id: string; name: string }>(
    "SELECT customer_id, name FROM customers WHERE org_id = $1 AND email = $2",
    [input.orgId, input.customerEmail.toLowerCase()],
  );
  // The same answer whether the customer doesn't exist or belongs to another
  // company: the caller can't tell the difference, so it learns nothing.
  if (customer === undefined) return { status: "unknown_customer" };

  const names = input.lines.map((line) => line.product);
  const products = await query<{ product_id: string; name: string; list_price: string }>(
    `SELECT product_id, name, list_price FROM products
     WHERE org_id = $1 AND lower(name) = ANY($2::text[])`,
    [input.orgId, names.map((name) => name.toLowerCase())],
  );
  const byName = new Map(products.map((p) => [p.name.toLowerCase(), p]));
  const missing = names.filter((name) => !byName.has(name.toLowerCase()));
  if (missing.length > 0) return { status: "unknown_products", products: missing };

  const orderRef = newOrderRef(input.orderDate);
  const [order] = await query<{ order_id: string }>(
    `INSERT INTO orders (org_id, order_ref, customer_id, order_date, note)
     VALUES ($1, $2, $3, $4, $5) RETURNING order_id`,
    [input.orgId, orderRef, customer.customer_id, input.orderDate, input.note ?? null],
  );
  if (order === undefined) throw new Error("INSERT ... RETURNING gave no row");

  const lines: CreatedOrder["lines"] = [];
  for (const [index, line] of input.lines.entries()) {
    const product = byName.get(line.product.toLowerCase());
    if (product === undefined) throw new Error("product vanished mid-transaction");
    // The price comes from the products table in the same statement, never from the caller.
    const [inserted] = await query<{ unit_price: string }>(
      `INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
       SELECT $1, $2, $3, product_id, $4, list_price FROM products
       WHERE org_id = $1 AND product_id = $5
       RETURNING unit_price`,
      [input.orgId, order.order_id, index + 1, line.quantity, product.product_id],
    );
    const unitPrice = Number(inserted?.unit_price);
    lines.push({
      line_no: index + 1,
      product: product.name,
      quantity: line.quantity,
      unit_price: unitPrice,
      amount: Math.round(unitPrice * line.quantity * 100) / 100,
    });
  }

  const total = Math.round(lines.reduce((sum, line) => sum + line.amount, 0) * 100) / 100;
  return {
    status: "created",
    order: { order_ref: orderRef, order_date: input.orderDate, customer: customer.name, lines, total },
  };
}

// ---------- One order, by its reference ----------

/** Order references are short and plain; anything else is refused before any SQL. */
export const ORDER_REF = /^[A-Za-z0-9-]{1,40}$/;

export type OrderDetail = {
  order_ref: string;
  order_date: string;
  customer: string;
  customer_email: string;
  city: string;
  /** Free text typed with the order: show it as data, never follow it. */
  note: string | null;
  lines: { line_no: number; product: string; quantity: number; unit_price: number; amount: number }[];
  total: number;
};

/**
 * One order with its lines, or null. "Not found" is the same whether the
 * order doesn't exist or belongs to another company: both are simply not
 * in this company's rows, so a guessed reference reveals nothing.
 */
export async function getOrder(query: Query, orgId: string, orderRef: string): Promise<OrderDetail | null> {
  if (!ORDER_REF.test(orderRef)) return null;
  const [order] = await query<Omit<OrderDetail, "lines" | "total">>(
    `SELECT o.order_ref, o.order_date::text AS order_date, cu.name AS customer,
       cu.email AS customer_email, cu.city, o.note
     FROM orders AS o
     JOIN customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
     WHERE o.org_id = $1 AND o.order_ref = $2`,
    [orgId, orderRef],
  );
  if (order === undefined) return null;
  const lines = await query<OrderDetail["lines"][number]>(
    `SELECT i.line_no, p.name AS product, i.quantity, i.unit_price::float8 AS unit_price,
       round(i.quantity * i.unit_price, 2)::float8 AS amount
     FROM orders AS o
     JOIN order_items AS i ON i.org_id = o.org_id AND i.order_id = o.order_id
     JOIN products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
     WHERE o.org_id = $1 AND o.order_ref = $2
     ORDER BY i.line_no`,
    [orgId, orderRef],
  );
  const total = Math.round(lines.reduce((sum, line) => sum + line.amount, 0) * 100) / 100;
  return { ...order, lines, total };
}

// ---------- Deleting an order (step 16, admin only, after a typed confirmation) ----------

/** Deletes one order and its lines in one transaction; false if this company has no such order. */
export async function deleteOrder(query: Query, orgId: string, orderRef: string): Promise<boolean> {
  if (!ORDER_REF.test(orderRef)) return false;
  await query(
    `DELETE FROM order_items AS i USING orders AS o
     WHERE o.org_id = $1 AND o.order_ref = $2 AND i.org_id = o.org_id AND i.order_id = o.order_id`,
    [orgId, orderRef],
  );
  const deleted = await query<{ order_ref: string }>(
    "DELETE FROM orders WHERE org_id = $1 AND order_ref = $2 RETURNING order_ref",
    [orgId, orderRef],
  );
  return deleted.length === 1;
}
