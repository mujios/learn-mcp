/**
 * Applies the numbered migrations.
 *
 *   yarn db:migrate                    the shared database, dev branch
 *   yarn db:migrate:production         the shared database, step-14 branch
 *   yarn db:migrate:all                the shared database AND every dedicated
 *   yarn db:migrate:all:production     tenant database, so they all keep one schema
 *
 * Dedicated databases are found in .env (DATABASE_URL_HYPERDRIVE_<NAME>, or
 * DATABASE_URL_PRODUCTION_HYPERDRIVE_<NAME>), written by yarn db:create-dedicated.
 * With --all, the run stops if the shared tenants directory names a database
 * this machine can't reach, rather than leaving that tenant behind.
 */
import pg from "pg";
import { databaseTarget, dedicatedTargets } from "./database-url.ts";
import { migrateDatabase } from "./migrations.ts";

const all = process.argv.includes("--all");
const shared = databaseTarget();
const dedicated = all ? dedicatedTargets(shared.name) : [];

if (all) {
  // Every database the tenants directory routes to must be on our list.
  const client = new pg.Client({ connectionString: shared.url });
  await client.connect();
  try {
    const exists = (await client.query("SELECT to_regclass('public.tenants') AS t")).rows[0]?.t;
    if (exists !== null) {
      const { rows } = await client.query<{ binding: string }>(
        "SELECT DISTINCT database_binding AS binding FROM tenants WHERE database_binding IS NOT NULL",
      );
      const missing = rows.map((r) => r.binding).filter((b) => !dedicated.some((d) => d.binding === b));
      if (missing.length > 0) {
        throw new Error(`Tenants use ${missing.join(", ")}, but .env has no owner URL for it. Nothing was migrated.`);
      }
    }
  } finally {
    await client.end();
  }
}

await migrateDatabase(shared.url, `the shared database, ${shared.name} branch (${shared.endpoint})`);
for (const target of dedicated) {
  await migrateDatabase(target.url, `${target.binding}, database ${target.database} (${target.endpoint})`);
}
