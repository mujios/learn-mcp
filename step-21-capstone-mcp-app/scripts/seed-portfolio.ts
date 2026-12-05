/**
 * Gives your own company the demo portfolio, so the account you connect from
 * Claude or ChatGPT has properties, leases, rent and tickets to ask about.
 *
 *   yarn db:seed --email you@example.com                  local D1 + dev branch
 *   yarn db:seed:staging --email you@example.com          staging D1 + staging branch
 *   yarn db:seed:production --email you@example.com       remote D1 + production branch
 *
 * It looks up the companies where that account is an admin (in the auth
 * database, D1) and runs seed_demo_portfolio (migration 003) for each one that
 * has no properties yet, in that company's own database (shared or dedicated).
 * Dates are relative to today, so "overdue" and "this month" are always current.
 */
import { parseArgs } from "node:util";
import { withTransaction } from "../src/db/postgres.ts";
import { companyDatabase, findAdminCompanies, parseEmail } from "./companies.ts";
import { databaseTarget } from "./database-url.ts";

const { values } = parseArgs({
  options: { email: { type: "string" }, staging: { type: "boolean", default: false }, production: { type: "boolean", default: false } },
});

const email = parseEmail(values.email);
if (email === null) {
  console.error("Usage: yarn db:seed --email you@example.com [--staging | --production]");
  process.exit(1);
}

const target = databaseTarget();
const companies = findAdminCompanies(email, target.name);
if (companies.length === 0) {
  console.error(
    `No company found where ${email} is an admin. Sign up first (yarn dev, then /sign-in), ` +
      "or connect from Claude, then run this again.",
  );
  process.exit(1);
}

console.log(`Seeding on the ${target.name} branch (${target.endpoint})`);
for (const company of companies) {
  const database = await companyDatabase(target, company.id);
  // As the owner (seed_demo_portfolio is owner-only), one transaction per company.
  const seeded = await withTransaction(database.url, async (query) => {
    const [has] = await query<{ n: number }>("SELECT count(*)::int AS n FROM properties WHERE org_id = $1", [company.id]);
    if ((has?.n ?? 0) > 0) return false;
    await query("SELECT seed_demo_portfolio($1, current_date)", [company.id]);
    return true;
  });
  console.log(seeded ? `  ${company.name}: seeded the demo portfolio` : `  ${company.name}: already has properties, left as it is`);
}
