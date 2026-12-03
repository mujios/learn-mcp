/**
 * Copies the demo company's sales into your own company, so the account you
 * connect from Claude or ChatGPT has data to ask about.
 *
 *   yarn db:seed --email you@example.com                  local D1 + dev branch
 *   yarn db:seed:production --email you@example.com       remote D1 + step-06 branch
 *
 * It looks up the companies where that account is an admin (in the auth
 * database, D1) and copies the demo data into each one that has none yet.
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { copyDemoCompany } from "../src/db/demo.ts";
import { withTransaction } from "../src/db/postgres.ts";
import { databaseTarget } from "./database-url.ts";

const { values } = parseArgs({
  options: { email: { type: "string" }, production: { type: "boolean", default: false } },
});

// d1 execute has no query parameters, so the email goes into the SQL text.
// Only a plain address is accepted, so it can't carry a quote or anything else.
const EMAIL = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
const email = values.email?.trim().toLowerCase() ?? "";
if (!EMAIL.test(email)) {
  console.error("Usage: yarn db:seed --email you@example.com [--production]");
  process.exit(1);
}

const target = databaseTarget(values.production ? ["--production"] : []);

type Company = { id: string; name: string };

/** Runs one read-only query on the auth database through Wrangler, without a shell. */
function findAdminCompanies(): Company[] {
  const query =
    'SELECT o."id" AS id, o."name" AS name FROM "member" m ' +
    'JOIN "user" u ON u."id" = m."userId" JOIN "organization" o ON o."id" = m."organizationId" ' +
    `WHERE lower(u."email") = '${email}' AND m."role" = 'admin'`;
  const wrangler = fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url));
  const result = spawnSync(
    process.execPath,
    [wrangler, "d1", "execute", "learn-mcp-step-06-auth",
      values.production ? "--remote" : "--local", "--json", "--command", query],
    { encoding: "utf8" },
  );
  if (result.status !== 0) throw new Error(`wrangler d1 execute failed:\n${result.stderr}`);
  const [first] = JSON.parse(result.stdout) as { results: Company[] }[];
  return first?.results ?? [];
}

const companies = findAdminCompanies();
if (companies.length === 0) {
  console.error(
    `No company found where ${email} is an admin. Sign up first (yarn dev, then /sign-in), ` +
      "or connect from Claude, then run this again.",
  );
  process.exit(1);
}

console.log(`Seeding on the ${target.name} branch (${target.endpoint})`);
for (const company of companies) {
  // As the owner, which may read the demo company; one transaction per company.
  const result = await withTransaction(target.url, (query) => copyDemoCompany(query, company.id));
  console.log(
    result === "copied"
      ? `  ${company.name}: copied the demo sales`
      : `  ${company.name}: already has sales data, left as it is`,
  );
}
