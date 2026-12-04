/**
 * Makes a company's policies and catalog searchable by meaning: splits each
 * policy document into one passage per rule, embeds every passage and every
 * product description with bge-m3, and stores them (replacing earlier versions).
 *
 *   yarn embed --email you@example.com --policies wholesale
 *   yarn embed --email someone@else.com --policies retail
 *   yarn embed:production --email you@example.com --policies wholesale
 *
 * --policies picks a folder in db/policies/ (wholesale: discounts up to 15%;
 * retail: up to 8%, so the same question gets each company's own rule).
 * --embedder test uses the offline test embedder instead of the real model.
 * It acts on every company where the account is an admin, in whichever
 * database that company lives (shared or dedicated), as the owner role.
 */
import { parseArgs } from "node:util";
import { withTransaction } from "../src/db/postgres.ts";
import { embedProducts, loadPolicies } from "../src/search/load.ts";
import { companyDatabase, findAdminCompanies, parseEmail } from "./companies.ts";
import { databaseTarget } from "./database-url.ts";
import { scriptEmbedder } from "./embedders.ts";
import { readPolicySet } from "./policy-sets.ts";

const { values } = parseArgs({
  options: {
    email: { type: "string" },
    policies: { type: "string" },
    embedder: { type: "string" },
    production: { type: "boolean", default: false },
  },
});

const email = parseEmail(values.email);
if (email === null || values.policies === undefined) {
  console.error("Usage: yarn embed --email you@example.com --policies wholesale|retail [--embedder test] [--production]");
  process.exit(1);
}

const target = databaseTarget(values.production ? ["--production"] : []);
const sources = readPolicySet(values.policies);
const companies = findAdminCompanies(email, values.production);
if (companies.length === 0) {
  console.error(`No company found where ${email} is an admin. Sign up and run yarn db:seed first.`);
  process.exit(1);
}

const { embedder, dispose } = await scriptEmbedder(values.embedder);
try {
  console.log(`Embedding with ${embedder.model} on the ${target.name} branch (${target.endpoint})`);
  for (const company of companies) {
    const database = await companyDatabase(target, company.id);
    const result = await withTransaction(database.url, async (query) => ({
      ...(await loadPolicies(query, { orgId: company.id, sources, embedder, updatedBy: "yarn embed" })),
      products: await embedProducts(query, company.id, embedder),
    }));
    console.log(
      `  ${company.name}${database.binding ? ` (${database.binding})` : ""}: ${result.documents} ` +
        `document(s), ${result.passages} passage(s) from "${values.policies}", ${result.products} product(s) embedded`,
    );
  }
} finally {
  await dispose();
}
