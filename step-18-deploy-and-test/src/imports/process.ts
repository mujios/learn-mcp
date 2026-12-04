/**
 * Writing one queue message's rows into Neon, idempotently. Runs inside one
 * transaction for the company (forTenant: RLS on), so a message's orders and
 * its import_rows land together or not at all.
 *
 * Idempotent, because Queues deliver at least once:
 *   - rows already recorded in import_rows are skipped;
 *   - an order this same import already created (orders.import_id) is
 *     recognised and not inserted twice;
 *   - counts come from import_rows, never from a counter.
 */
import type { Query } from "../db/postgres";
import { ORDER_REF } from "../sales/orders";
import type { ImportRow } from "./csv";

const QUANTITY_MAX = 10_000;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

type RowOutcome = { row_no: number; status: "imported" | "failed"; order_ref: string | null; reason: string | null };

function validDate(value: string): boolean {
  if (!ISO_DATE.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value) && date.getTime() <= Date.now();
}

/** Imports the rows of one message. Returns how many rows were newly recorded as imported or failed. */
export async function importRows(
  query: Query,
  args: { orgId: string; importId: string; rows: ImportRow[] },
): Promise<{ imported: number; failed: number }> {
  const { orgId, importId } = args;
  const seen = new Set(
    (
      await query<{ row_no: number }>(
        "SELECT row_no FROM import_rows WHERE org_id = $1 AND import_id = $2 AND row_no = ANY($3::int[])",
        [orgId, importId, args.rows.map((r) => r.row_no)],
      )
    ).map((r) => r.row_no),
  );
  const rows = args.rows.filter((r) => !seen.has(r.row_no));
  if (rows.length === 0) return { imported: 0, failed: 0 }; // a redelivered message: already done

  // Look up every customer and product the rows name, in two queries.
  const customers = new Map(
    (
      await query<{ customer_id: string; email: string }>(
        "SELECT customer_id, email FROM customers WHERE org_id = $1 AND email = ANY($2::text[])",
        [orgId, [...new Set(rows.map((r) => r.customer_email.toLowerCase()))]],
      )
    ).map((c) => [c.email, c.customer_id]),
  );
  const products = new Map(
    (
      await query<{ product_id: string; name: string }>(
        "SELECT product_id, name FROM products WHERE org_id = $1 AND lower(name) = ANY($2::text[])",
        [orgId, [...new Set(rows.map((r) => r.product.toLowerCase()))]],
      )
    ).map((p) => [p.name.toLowerCase(), p.product_id]),
  );

  const outcomes: RowOutcome[] = [];
  const orders = new Map<string, ImportRow[]>();
  for (const row of rows) orders.set(row.order_ref.toUpperCase(), [...(orders.get(row.order_ref.toUpperCase()) ?? []), row]);

  for (const lines of orders.values()) {
    const ref = lines[0]!.order_ref;
    // Check every line; one bad line fails the whole order (a half order is worse than none).
    const problems = new Map<number, string>();
    for (const line of lines) {
      const quantity = Number(line.quantity);
      if (!ORDER_REF.test(line.order_ref)) problems.set(line.row_no, "order_ref must be letters, digits and dashes (1-40)");
      else if (!validDate(line.order_date)) problems.set(line.row_no, `order_date "${line.order_date.slice(0, 20)}" isn't a past YYYY-MM-DD date`);
      else if (!customers.has(line.customer_email.toLowerCase())) problems.set(line.row_no, "no customer with that email");
      else if (!products.has(line.product.toLowerCase())) problems.set(line.row_no, `no product named "${line.product.slice(0, 60)}"`);
      else if (!Number.isInteger(quantity) || quantity < 1 || quantity > QUANTITY_MAX) problems.set(line.row_no, `quantity must be a whole number from 1 to ${QUANTITY_MAX}`);
    }
    const first = lines[0]!;
    if (problems.size === 0 && lines.some((l) => l.order_date !== first.order_date || l.customer_email.toLowerCase() !== first.customer_email.toLowerCase())) {
      for (const l of lines) problems.set(l.row_no, "rows of this order disagree on its date or customer");
    }
    const duplicate = new Set<string>();
    if (problems.size === 0) {
      for (const l of lines) {
        const key = l.product.toLowerCase();
        if (duplicate.has(key)) problems.set(l.row_no, "the same product appears twice in this order");
        duplicate.add(key);
      }
    }
    if (problems.size > 0) {
      for (const l of lines) {
        outcomes.push({ row_no: l.row_no, status: "failed", order_ref: ref, reason: problems.get(l.row_no) ?? "another row of this order is invalid" });
      }
      continue;
    }

    const [existing] = await query<{ import_id: string | null }>(
      "SELECT import_id FROM orders WHERE org_id = $1 AND order_ref = $2",
      [orgId, ref],
    );
    if (existing !== undefined && existing.import_id !== importId) {
      for (const l of lines) outcomes.push({ row_no: l.row_no, status: "failed", order_ref: ref, reason: `order ${ref} already exists` });
      continue;
    }
    if (existing === undefined) {
      const [order] = await query<{ order_id: string }>(
        `INSERT INTO orders (org_id, order_ref, customer_id, order_date, import_id)
         VALUES ($1, $2, $3, $4, $5) RETURNING order_id`,
        [orgId, ref, customers.get(first.customer_email.toLowerCase()), first.order_date, importId],
      );
      for (const [index, line] of lines.entries()) {
        // Today's catalog price, from the products table in the same statement (never from the file).
        await query(
          `INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
           SELECT $1, $2, $3, product_id, $4, list_price FROM products WHERE org_id = $1 AND product_id = $5`,
          [orgId, order!.order_id, index + 1, Number(line.quantity), products.get(line.product.toLowerCase())],
        );
      }
    }
    // existing.import_id === importId: an earlier delivery created it; just record the rows.
    for (const l of lines) outcomes.push({ row_no: l.row_no, status: "imported", order_ref: ref, reason: null });
  }

  await recordRows(query, orgId, importId, outcomes);
  return {
    imported: outcomes.filter((o) => o.status === "imported").length,
    failed: outcomes.filter((o) => o.status === "failed").length,
  };
}

/** Records row outcomes; a row already recorded keeps its first outcome. */
export async function recordRows(query: Query, orgId: string, importId: string, outcomes: RowOutcome[]): Promise<void> {
  if (outcomes.length === 0) return;
  await query(
    `INSERT INTO import_rows (org_id, import_id, row_no, status, order_ref, reason)
     SELECT $1, $2, t.row_no, t.status, t.order_ref, t.reason
     FROM unnest($3::int[], $4::text[], $5::text[], $6::text[]) AS t(row_no, status, order_ref, reason)
     ON CONFLICT (org_id, import_id, row_no) DO NOTHING`,
    [
      orgId,
      importId,
      outcomes.map((o) => o.row_no),
      outcomes.map((o) => o.status),
      outcomes.map((o) => o.order_ref),
      outcomes.map((o) => o.reason?.slice(0, 300) ?? null),
    ],
  );
}

/** Marks an import done once every row has an outcome. Safe to call any number of times. */
export async function finishIfComplete(query: Query, orgId: string, importId: string): Promise<void> {
  await query(
    `UPDATE imports SET status = 'done', finished_at = now()
     WHERE org_id = $1 AND import_id = $2 AND status = 'queued'
       AND total_rows = (SELECT count(*) FROM import_rows WHERE org_id = $1 AND import_id = $2)`,
    [orgId, importId],
  );
}
