/**
 * Copies the demo company's sales into your own company, so the account you
 * connect from Claude or ChatGPT has data to ask about.
 *
 *   yarn db:seed --email you@example.com                  local D1 + dev branch
 *   yarn db:seed:production --email you@example.com       remote D1 + step-10 branch
 *
 * It looks up the companies where that account is an admin (in the auth
 * database, D1) and copies the demo data into each one that has none yet.
 * Then run `yarn embed` to make the catalog and policies searchable.
 */
import { parseArgs } from "node:util";
import { copyDemoCompany, copyDemoCompanyAcross } from "../src/db/demo.ts";
import { withTransaction } from "../src/db/postgres.ts";
import { companyDatabase, findAdminCompanies, parseEmail } from "./companies.ts";
import { databaseTarget } from "./database-url.ts";

const { values } = parseArgs({
  options: { email: { type: "string" }, production: { type: "boolean", default: false } },
});

const email = parseEmail(values.email);
if (email === null) {
  console.error("Usage: yarn db:seed --email you@example.com [--production]");
  process.exit(1);
}

const target = databaseTarget(values.production ? ["--production"] : []);
const companies = findAdminCompanies(email, values.production);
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
  // As the owner, which may read the demo company; one transaction per company.
  const result =
    database.binding === null
      ? await withTransaction(target.url, (query) => copyDemoCompany(query, company.id))
      : await withTransaction(target.url, (shared) =>
          withTransaction(database.url, (query) => copyDemoCompanyAcross(shared, query, company.id)),
        );
  console.log(
    result === "copied"
      ? `  ${company.name}: copied the demo sales`
      : `  ${company.name}: already has sales data, left as it is`,
  );
}
