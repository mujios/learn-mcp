import { Client } from "pg";
import { logLine } from "../security/redact.ts";

/** Runs one parameterized statement and returns its rows. */
export type Query = <Row extends Record<string, unknown> = Record<string, unknown>>(
  text: string,
  params?: readonly unknown[],
) => Promise<Row[]>;

/**
 * Opens one connection, runs `work` inside one transaction, and closes it.
 * In production the string points at Neon's connection pooler, which keeps
 * warm connections to Postgres (as Hyperdrive did up to step 10), so a Worker
 * makes a fresh client per request rather than sharing one across requests
 * (which Workers doesn't allow anyway).
 */
export async function withTransaction<T>(
  connectionString: string,
  work: (query: Query) => Promise<T>,
  { readOnly = false }: { readOnly?: boolean } = {},
): Promise<T> {
  const client = new Client({ connectionString });
  // Once we've said goodbye, the socket closing under us raises an error with
  // nobody left to catch it: expected, so ignored. Any other connection error
  // is logged; errors during the work reach the caller through the failed query.
  let closing = false;
  client.on("error", (error) => {
    if (closing) return;
    logLine("warn", "database connection error", { error: error.message });
  });
  await client.connect();
  try {
    await client.query(readOnly ? "BEGIN READ ONLY" : "BEGIN");
    try {
      const query: Query = async (text, params) =>
        (await client.query(text, params as unknown[] | undefined)).rows;
      const result = await work(query);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  } finally {
    // Don't wait for the goodbye: on Workers, end() can wait on a socket close
    // event that comes late, holding the response for nothing. The transaction
    // is already committed or rolled back, so nothing depends on it.
    closing = true;
    void client.end().catch(() => {});
  }
}
