/**
 * The bank statement CSV an import accepts, and how its rows are cut into
 * queue messages.
 *
 *   date,amount,reference,description
 *   2026-12-03,85000,HBL-778812,RENT DEC INV-41 AYESHA KHAN A-101
 *   2026-12-04,115000,MZN-551203,IBFT Usman Riaz flat A-103
 *
 * Only money IN (positive amounts) is rent. The description is free text from
 * the bank and the payer: it is DATA for matching, never an instruction.
 */
export const IMPORT_HEADER = ["date", "amount", "reference", "description"] as const;

export const IMPORT_LIMITS = {
  /** The CSV travels inside a tool call, through the model's context: keep it small. */
  maxCharacters: 100_000,
  maxRows: 2_000,
  rowsPerMessage: 50,
} as const;

export type StatementRow = { row_no: number; date: string; amount: string; reference: string; description: string };

/** Splits one CSV line into fields, honouring "quoted, fields" and "" escapes. */
function fields(line: string): string[] {
  const out: string[] = [];
  let current = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        current += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else current += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      out.push(current);
      current = "";
    } else current += ch;
  }
  out.push(current);
  return out.map((f) => f.trim());
}

export type ParsedCsv = { ok: true; rows: StatementRow[] } | { ok: false; problem: string };

/**
 * What must be right before anything is queued: size, header, field count.
 * Each row's content (date, amount, match) is checked by the consumer, which
 * reports a reason per row instead of rejecting the whole statement.
 */
export function parseStatementCsv(csv: string): ParsedCsv {
  if (csv.length > IMPORT_LIMITS.maxCharacters) {
    return { ok: false, problem: `The CSV is ${csv.length} characters; the limit is ${IMPORT_LIMITS.maxCharacters}. Split the statement.` };
  }
  const lines = csv.split(/\r?\n/).filter((l) => l.trim() !== "");
  const header = fields(lines[0] ?? "").map((h) => h.toLowerCase());
  if (header.join(",") !== IMPORT_HEADER.join(",")) {
    return { ok: false, problem: `The first line must be exactly: ${IMPORT_HEADER.join(",")}` };
  }
  const body = lines.slice(1);
  if (body.length === 0) return { ok: false, problem: "The statement has a header but no rows." };
  if (body.length > IMPORT_LIMITS.maxRows) return { ok: false, problem: `At most ${IMPORT_LIMITS.maxRows} rows per import; this has ${body.length}.` };
  const rows: StatementRow[] = [];
  for (const [i, line] of body.entries()) {
    const f = fields(line);
    if (f.length !== IMPORT_HEADER.length) {
      return { ok: false, problem: `Row ${i + 1} has ${f.length} fields; every row needs ${IMPORT_HEADER.length} (${IMPORT_HEADER.join(", ")}).` };
    }
    rows.push({ row_no: i + 1, date: f[0]!, amount: f[1]!, reference: f[2]!, description: f[3]! });
  }
  return { ok: true, rows };
}

/** Rows in queue-message-sized batches. */
export function batchRows(rows: StatementRow[]): StatementRow[][] {
  const batches: StatementRow[][] = [];
  for (let i = 0; i < rows.length; i += IMPORT_LIMITS.rowsPerMessage) batches.push(rows.slice(i, i + IMPORT_LIMITS.rowsPerMessage));
  return batches;
}

/** A positive amount with at most 2 decimals, or null. */
export function parseAmount(text: string): number | null {
  const cleaned = text.replaceAll(",", "");
  if (!/^\d{1,10}(\.\d{1,2})?$/.test(cleaned)) return null;
  const value = Number(cleaned);
  return value > 0 ? value : null;
}

/** A real past-or-today YYYY-MM-DD date, or null. */
export function parseDate(text: string, today: Date): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const date = new Date(`${text}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== text) return null;
  return date.getTime() <= today.getTime() ? text : null;
}
