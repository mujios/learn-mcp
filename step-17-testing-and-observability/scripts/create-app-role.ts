/**
 * Lets stockroom_app (created by migration 005) log in, with a new long
 * random password, and writes its connection string into .env.
 *
 *   yarn db:app-role               dev branch  -> CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE
 *   yarn db:app-role:production    step-15     -> APP_DATABASE_URL_PRODUCTION (for Hyperdrive)
 *
 * Run it after `yarn db:migrate`. Running it again rotates the password.
 * The password is never printed: it goes from this script into .env, and
 * (for production) from .env into Hyperdrive.
 */
import { randomBytes } from "node:crypto";
import pg from "pg";
import { databaseTarget, mirrorForWorker, setEnvLine } from "./database-url.ts";

const ROLE = "stockroom_app";
const target = databaseTarget();
const envName =
  target.name === "production"
    ? "APP_DATABASE_URL_PRODUCTION"
    : "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE";

// 32 random bytes: far beyond Neon's minimum password strength.
const password = randomBytes(32).toString("base64url");

const client = new pg.Client({ connectionString: target.url });
await client.connect();
try {
  const [exists] = (await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [ROLE])).rows;
  if (exists === undefined) throw new Error(`${ROLE} doesn't exist yet. Run the migrations first.`);
  // DDL can't take parameters, so format() quotes the password safely (%L).
  const [{ statement }] = (
    await client.query<{ statement: string }>(
      "SELECT format('ALTER ROLE %I WITH LOGIN PASSWORD %L', $1::text, $2::text) AS statement",
      [ROLE, password],
    )
  ).rows as [{ statement: string }];
  await client.query(statement);
} finally {
  await client.end();
}

// The same branch, as stockroom_app. Hyperdrive pools connections itself, so
// it gets Neon's direct endpoint, not the "-pooler" one.
const url = new URL(target.url);
url.username = ROLE;
url.password = password;
url.hostname = url.hostname.replace("-pooler.", ".");
url.searchParams.delete("channel_binding");
url.searchParams.set("sslmode", "require");

setEnvLine(envName, url.toString());
mirrorForWorker(envName, url.toString());

// The role belongs to the whole branch, so the dedicated databases on it use
// the same password: update their connection strings too.
const dedicatedPrefix =
  target.name === "production" ? "APP_DATABASE_URL_PRODUCTION_HYPERDRIVE_" : "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_";
for (const name of Object.keys(process.env).filter((n) => n.startsWith(dedicatedPrefix))) {
  const dedicated = new URL(process.env[name] as string);
  dedicated.password = password;
  setEnvLine(name, dedicated.toString());
  mirrorForWorker(name, dedicated.toString());
}

console.log(`${ROLE} can log in on the ${target.name} branch (${target.endpoint}).`);
console.log(`Its connection string is in .env as ${envName}.`);
