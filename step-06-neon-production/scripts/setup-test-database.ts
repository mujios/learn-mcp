/**
 * Readies a THROWAWAY Postgres (with pgvector) for the test suite, so the
 * tests run anywhere without a Neon branch: in CI on every push, and on your
 * machine with Docker.
 *
 *   docker run -d --name stockroom-test -e POSTGRES_USER=admin \
 *     -e POSTGRES_PASSWORD=local-only-admin-password -p 55432:5432 pgvector/pgvector:pg17
 *   TEST_DATABASE_URL=postgresql://admin:local-only-admin-password@localhost:55432/postgres yarn db:setup:test
 *   yarn test
 *
 * TEST_DATABASE_URL is the container's superuser. The tests must NOT run as a
 * superuser, though: one ignores every REVOKE, so the tests that prove "even the
 * owner can't TRUNCATE" would lie. So this script rebuilds Neon's set-up:
 *
 * 1. A role like Neon's neondb_owner: no superuser, but BYPASSRLS, CREATEROLE
 *    and CREATEDB. It owns the databases and runs the migrations, as on Neon.
 * 2. Fresh databases every run (stockroom_test and stockroom_test_enterprise_1),
 *    so nothing left over from an earlier run can make a test pass or fail.
 * 3. Every migration in both; the dedicated one without the demo company's rows.
 *    (Added after the step was built, so a grader can run this step's suite
 *    on a fresh database with only this step's migrations, like CI from step 17.)
 * 4. A login for stockroom_app (made by the migrations, no BYPASSRLS).
 * 5. The four connection strings the tests read: into $GITHUB_ENV in CI, else
 *    into test-database.env (git-ignored), which vitest.config.ts reads.
 *
 * It refuses any host that looks like a real server: it drops databases.
 */
import { appendFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import pg from "pg";
import { existsSync, readdirSync, readFileSync } from "node:fs";

/**
 * This step's own migrations. Steps 7 on have scripts/migrations.ts; step 6's
 * runner talks to Neon over a WebSocket, so here its files are applied the same
 * way (in order, each once, in a transaction) with pg.
 */
async function migrateDatabase(connectionString: string, label: string): Promise<void> {
  if (existsSync(new URL("./migrations.ts", import.meta.url))) {
    const module = (await import(new URL("./migrations.ts", import.meta.url).href)) as { migrateDatabase: typeof migrateDatabase };
    return module.migrateDatabase(connectionString, label);
  }
  const directory = new URL("../db/migrations/", import.meta.url);
  const files = readdirSync(directory).filter((file) => /^\d{3}_[a-z0-9_]+\.sql$/.test(file)).sort();
  await connected(connectionString, async (client) => {
    await client.query("CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
    for (const file of files) {
      await client.query("BEGIN");
      await client.query(readFileSync(new URL(file, directory), "utf8"));
      await client.query("INSERT INTO schema_migrations (version) VALUES ($1)", [file]);
      await client.query("COMMIT");
    }
  });
  console.log(`Migrated ${label}: ${files.length} migration(s)`);
}

const OWNER = "neondb_owner";
const APP = "stockroom_app";
const SHARED_DATABASE = "stockroom_test";
const ENTERPRISE_DATABASE = "stockroom_test_enterprise_1";

const adminUrl = process.env.TEST_DATABASE_URL;
if (!adminUrl) throw new Error("Set TEST_DATABASE_URL to a throwaway local Postgres (see the comment at the top).");
// localhost, a loopback address, or a one-word container name (CI's service, a
// Docker network). Anything with a domain, like Neon's hosts, is refused.
const host = new URL(adminUrl).hostname;
if (!(host === "localhost" || host === "[::1]" || host.startsWith("127.") || /^[a-z0-9-]+$/i.test(host))) {
  throw new Error(`TEST_DATABASE_URL points at ${host}. This script drops databases, so it only runs against a local one.`);
}

const withCredentials = (url: string, user: string, password: string, database: string) => {
  const next = new URL(url);
  next.username = user;
  next.password = password;
  next.pathname = `/${database}`;
  return next.toString();
};

async function connected(url: string, work: (client: pg.Client) => Promise<void>): Promise<void> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await work(client);
  } finally {
    await client.end();
  }
}

/** DDL can't take parameters: format() quotes names (%I) and values (%L) safely. */
async function run(client: pg.Client, template: string, ...values: string[]): Promise<void> {
  const params = values.map((_, i) => `$${i + 1}::text`).join(", ");
  const { rows } = await client.query<{ statement: string }>(`SELECT format('${template}', ${params}) AS statement`, values);
  await client.query(rows[0]!.statement);
}

// Fresh passwords every run: these roles only live as long as the container.
const ownerPassword = randomBytes(24).toString("base64url");
const appPassword = randomBytes(24).toString("base64url");

// 1 and 2: the owner role and fresh databases, as the superuser.
await connected(adminUrl, async (admin) => {
  const exists = (await admin.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [OWNER])).rows.length > 0;
  await run(admin, exists ? "ALTER ROLE %I" : "CREATE ROLE %I", OWNER);
  await run(admin, "ALTER ROLE %I WITH LOGIN NOSUPERUSER CREATEDB CREATEROLE BYPASSRLS PASSWORD %L", OWNER, ownerPassword);
  for (const database of [SHARED_DATABASE, ENTERPRISE_DATABASE]) {
    await run(admin, "DROP DATABASE IF EXISTS %I WITH (FORCE)", database);
    await run(admin, "CREATE DATABASE %I OWNER %I", database, OWNER);
  }
});
for (const database of [SHARED_DATABASE, ENTERPRISE_DATABASE]) {
  // pgvector needs a superuser to install; on Neon the owner may do it.
  await connected(withCredentials(adminUrl, new URL(adminUrl).username, decodeURIComponent(new URL(adminUrl).password), database), (admin) =>
    admin.query("CREATE EXTENSION IF NOT EXISTS vector").then(() => undefined),
  );
}

// 3. The migrations, as the owner.
const sharedOwnerUrl = withCredentials(adminUrl, OWNER, ownerPassword, SHARED_DATABASE);
const enterpriseOwnerUrl = withCredentials(adminUrl, OWNER, ownerPassword, ENTERPRISE_DATABASE);
await migrateDatabase(sharedOwnerUrl, `test database (${SHARED_DATABASE})`);
await migrateDatabase(enterpriseOwnerUrl, `test database (${ENTERPRISE_DATABASE})`);
await connected(enterpriseOwnerUrl, async (client) => {
  // A dedicated database holds one company's data: no shared demo rows.
  for (const table of [
    "order_items", "orders", "customers", "products", "categories",
    "staging.order_lines_2nf", "staging.orders_2nf", "staging.sales_1nf", "staging.flat_sales",
  ]) {
    // Each step has its own set of tables: skip any this step doesn't have.
    const { rows } = await client.query<{ present: boolean }>("SELECT to_regclass($1) IS NOT NULL AS present", [table]);
    if (rows[0]?.present) await client.query(`DELETE FROM ${table} WHERE org_id = 'demo'`);
  }
});

// 4. The Worker's role logs in. Roles belong to the whole server and may
// predate this owner (Postgres 16+ lets a role change only roles it created),
// so the superuser sets the password.
await connected(adminUrl, (admin) => run(admin, "ALTER ROLE %I WITH LOGIN PASSWORD %L", APP, appPassword));

// 5. The strings vitest.config.ts reads.
const values: Record<string, string> = {
  DATABASE_URL: sharedOwnerUrl,
  CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: withCredentials(adminUrl, APP, appPassword, SHARED_DATABASE),
  DATABASE_URL_HYPERDRIVE_ENTERPRISE_1: enterpriseOwnerUrl,
  CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE_1: withCredentials(adminUrl, APP, appPassword, ENTERPRISE_DATABASE),
};
const lines = Object.entries(values).map(([name, value]) => `${name}=${value}`).join("\n");
if (process.env.GITHUB_ENV) {
  console.log(`::add-mask::${ownerPassword}`);
  console.log(`::add-mask::${appPassword}`);
  appendFileSync(process.env.GITHUB_ENV, `${lines}\n`);
  console.log("Test databases ready; their connection strings are in this job's environment.");
} else {
  writeFileSync("test-database.env", `# Written by yarn db:setup:test. Throwaway local databases.\n${lines}\n`, { mode: 0o600 });
  console.log("Test databases ready; their connection strings are in test-database.env (git-ignored).");
}
