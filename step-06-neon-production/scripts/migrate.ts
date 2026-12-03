/**
 * Applies db/migrations/NNN_name.sql in order, each exactly once.
 *
 *   yarn db:migrate               the dev branch (DATABASE_URL)
 *   yarn db:migrate:production    the step-06 branch (DATABASE_URL_PRODUCTION)
 *
 * Each file runs in its own transaction together with the row that records
 * it in schema_migrations, so a file either applies completely and is
 * recorded, or fails and leaves nothing behind. A lock stops two runs from
 * migrating at the same time.
 */
import { readdirSync, readFileSync } from "node:fs";
import pg from "pg";
import { databaseTarget } from "./database-url.ts";

const MIGRATIONS_DIR = new URL("../db/migrations/", import.meta.url);
const FILE_PATTERN = /^\d{3}_[a-z0-9_]+\.sql$/;
/** Any fixed number: the key of the advisory lock that serialises migration runs. */
const MIGRATION_LOCK_KEY = 5_050_505;

const target = databaseTarget();
console.log(`Migrating the ${target.name} branch (${target.endpoint})`);

const files = readdirSync(MIGRATIONS_DIR).filter((file) => FILE_PATTERN.test(file)).sort();

// One connection as the owner role, so every statement of a file runs in one
// session and one transaction.
const client = new pg.Client({ connectionString: target.url });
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
      throw new Error(`${file} failed and was rolled back: ${(error as Error).message}`);
    }
    console.log(`  applied ${file}`);
    ran++;
  }
  console.log(ran === 0 ? "Already up to date." : `Applied ${ran} migration(s).`);
} finally {
  await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY]).catch(() => {});
  await client.end();
}
