/**
 * Applies db/migrations/NNN_name.sql to ONE database, in order, each exactly
 * once. Each file runs in its own transaction together with the row that
 * records it in schema_migrations, so a file either applies completely and is
 * recorded, or fails and leaves nothing behind. A lock stops two runs from
 * migrating the same database at once.
 */
import { readdirSync, readFileSync } from "node:fs";
import pg from "pg";

const MIGRATIONS_DIR = new URL("../db/migrations/", import.meta.url);
const FILE_PATTERN = /^\d{3}_[a-z0-9_]+\.sql$/;
/** Any fixed number: the key of the advisory lock that serialises migration runs. */
const MIGRATION_LOCK_KEY = 5_050_505;

export async function migrateDatabase(connectionString: string, label: string): Promise<void> {
  console.log(`Migrating ${label}`);
  const files = readdirSync(MIGRATIONS_DIR).filter((file) => FILE_PATTERN.test(file)).sort();

  // One connection as the owner role, so every statement of a file runs in
  // one session and one transaction.
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version    text        PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);

    const { rows } = await client.query<{ version: string }>("SELECT version FROM schema_migrations");
    const applied = new Set(rows.map((row) => row.version));

    let ran = 0;
    for (const file of files) {
      if (applied.has(file)) continue;
      const sql = readFileSync(new URL(file, MIGRATIONS_DIR), "utf8");
      try {
        await client.query("BEGIN");
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (version) VALUES ($1)", [file]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw new Error(`${label}: ${file} failed and was rolled back: ${(error as Error).message}`);
      }
      console.log(`  applied ${file}`);
      ran++;
    }
    console.log(ran === 0 ? "  already up to date" : `  applied ${ran} migration(s)`);
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY]).catch(() => {});
    await client.end();
  }
}
