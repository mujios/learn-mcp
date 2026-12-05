/**
 * Creates a dedicated Neon database for one enterprise company, and readies it:
 *
 *   yarn db:create-dedicated --binding HYPERDRIVE_ENTERPRISE_1                dev branch
 *   yarn db:create-dedicated --binding HYPERDRIVE_ENTERPRISE_1 --production   production branch
 *
 * 1. CREATE DATABASE stockroom_enterprise_1 on the branch (as the owner).
 * 2. Apply the same numbered migrations as the shared database.
 *    (They hold no sample company: the demo portfolio is only ever loaded
 *    on request, for one company, by yarn db:seed.)
 * 3. Write its connection strings to .env: the owner's (for migrations) and
 *    stockroom_app's (for yarn dev and tests, or for Hyperdrive in production).
 *
 * Then point a company at it with yarn db:set-tier. Run yarn db:app-role first:
 * stockroom_app belongs to the whole branch and logs in here with the same password.
 */
import { parseArgs } from "node:util";
import pg from "pg";
import { appUrlName, databaseNameFor, databaseTarget, mirrorForWorker, ownerUrlName, setEnvLine } from "./database-url.ts";
import { migrateDatabase } from "./migrations.ts";

const { values } = parseArgs({
  options: {
    binding: { type: "string" },
    staging: { type: "boolean", default: false },
    production: { type: "boolean", default: false },
  },
});
const binding = values.binding ?? "";
const database = databaseNameFor(binding);
const target = databaseTarget();

const appEnvName = appUrlName(target.name);
const appUrl = process.env[appEnvName];
if (!appUrl || appUrl.includes("PASSWORD@HOST")) {
  throw new Error(`${appEnvName} isn't set. Run yarn db:app-role${values.production ? ":production" : ""} first.`);
}

// 1. The database itself. CREATE DATABASE can't run in a transaction or take parameters.
const admin = new pg.Client({ connectionString: target.url });
await admin.connect();
try {
  const exists = (await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [database])).rows.length > 0;
  if (exists) {
    console.log(`Database ${database} already exists on the ${target.name} branch (${target.endpoint}).`);
  } else {
    const [{ statement }] = (
      await admin.query<{ statement: string }>("SELECT format('CREATE DATABASE %I', $1::text) AS statement", [database])
    ).rows as [{ statement: string }];
    await admin.query(statement);
    console.log(`Created database ${database} on the ${target.name} branch (${target.endpoint}).`);
  }
} finally {
  await admin.end();
}

const withDatabase = (url: string) => {
  const next = new URL(url);
  next.pathname = `/${database}`;
  return next.toString();
};

// 2. Same schema as everyone else.
const ownerUrl = withDatabase(target.url);
setEnvLine(ownerUrlName(binding, target.name), ownerUrl);
await migrateDatabase(ownerUrl, `${binding}, database ${database}`);

// 3. How stockroom_app reaches it.
// yarn dev reads APP_DATABASE_URL_<NAME> (mirrored below); the eval scripts read the older name.
const appName = appUrlName(target.name, binding);
setEnvLine(appName, withDatabase(appUrl));
mirrorForWorker(appName, withDatabase(appUrl));
console.log(`Connection strings are in .env as ${ownerUrlName(binding, target.name)} and ${appName}.`);
