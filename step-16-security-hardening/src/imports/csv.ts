/**
 * The CSV an import accepts, and how its rows are cut into queue messages.
 *
 *   order_ref,order_date,customer_email,product,quantity
 *   HIST-1001,2025-03-02,orders@lahoremart.pk,Basmati Rice 5kg,4
 *   HIST-1001,2025-03-02,orders@lahoremart.pk,Green Tea 100g,10
 *
 * One row is one order line; rows with the same order_ref are one order.
 * Prices come from today's catalog (as create_order), never from the file.
 */

export const IMPORT_HEADER = ["order_ref", "order_date", "customer_email", "product", "quantity"] as const;

export const IMPORT_LIMITS = {
  /** The CSV travels inside a tool call, through the model's context: keep it small. */
  maxCharacters: 100_000,
  maxRows: 2_000,
  /** Rows per queue message. An order is never split across messages. */
  rowsPerMessage: 50,
} as const;

export type ImportRow = {
  row_no: number;
  order_ref: string;
  order_date: string;
  customer_email: string;
  product: string;
  quantity: string;
};

/** Splits one CSV line into fields, honouring "quoted, fields" and "" escapes. */
function fields(line: string): string[] {
  const out: string[] = [];
  let current = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { current += '"'; i++; }
      else if (ch === '"') quoted = false;
      else current += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") { out.push(current); current = ""; }
    else current += ch;
  }
  out.push(current);
  return out.map((f) => f.trim());
}

export type ParsedCsv = { ok: true; rows: ImportRow[] } | { ok: false; problem: string };

/**
 * Checks what must be right before anything is queued: the size, the header,
 * and the number of fields on each row. Each row's CONTENT (dates, customers,
 * products, quantities) is checked by the consumer, which records a reason
 * per bad row instead of rejecting the whole file.
 */
export function parseImportCsv(csv: string): ParsedCsv {
  if (csv.length > IMPORT_LIMITS.maxCharacters) {
    return { ok: false, problem: `The CSV is ${csv.length} characters; the limit is ${IMPORT_LIMITS.maxCharacters}. Split it into smaller imports.` };
  }
  const lines = csv.split(/\r?\n/).filter((line) => line.trim() !== "");
  const header = fields(lines[0] ?? "").map((h) => h.toLowerCase());
  if (header.join(",") !== IMPORT_HEADER.join(",")) {
    return { ok: false, problem: `The first line must be exactly: ${IMPORT_HEADER.join(",")}` };
  }
  const body = lines.slice(1);
  if (body.length === 0) return { ok: false, problem: "The CSV has a header but no rows." };
  if (body.length > IMPORT_LIMITS.maxRows) {
    return { ok: false, problem: `The CSV has ${body.length} rows; the limit is ${IMPORT_LIMITS.maxRows}. Split it into smaller imports.` };
  }
  const rows: ImportRow[] = [];
  for (const [index, line] of body.entries()) {
    const values = fields(line);
    if (values.length !== IMPORT_HEADER.length) {
      return { ok: false, problem: `Row ${index + 1} has ${values.length} fields; every row needs ${IMPORT_HEADER.length}.` };
    }
    const [order_ref, order_date, customer_email, product, quantity] = values as [string, string, string, string, string];
    rows.push({ row_no: index + 1, order_ref, order_date, customer_email, product, quantity });
  }
  return { ok: true, rows };
}

/**
 * Groups rows into orders (by order_ref, in file order) and packs whole
 * orders into messages of at most `rowsPerMessage` rows. An order with more
 * rows than that gets a message of its own.
 */
export function batchRows(rows: ImportRow[], rowsPerMessage: number = IMPORT_LIMITS.rowsPerMessage): ImportRow[][] {
  const orders = new Map<string, ImportRow[]>();
  for (const row of rows) {
    const key = row.order_ref.toUpperCase();
    orders.set(key, [...(orders.get(key) ?? []), row]);
  }
  const batches: ImportRow[][] = [];
  let current: ImportRow[] = [];
  for (const orderRows of orders.values()) {
    if (current.length > 0 && current.length + orderRows.length > rowsPerMessage) {
      batches.push(current);
      current = [];
    }
    current.push(...orderRows);
  }
  if (current.length > 0) batches.push(current);
  return batches;
}
