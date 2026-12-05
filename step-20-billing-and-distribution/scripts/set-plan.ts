/**
 * An operator command: give a company a plan WITHOUT a payment (a "comp"),
 * for directory reviewers, demo accounts and support cases.
 *
 *   yarn billing:set-plan --email admin@company.example --plan business [--production]
 *
 * Every company the address is an admin of gets the plan, marked active with
 * no Stripe subscription. A later Stripe event for that company still wins
 * (it is newer). Customers never reach this: it needs the database owner
 * string in .env and Wrangler access to the KV cache.
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { withTransaction } from "../src/db/postgres.ts";
import { findAdminCompanies, parseEmail } from "./companies.ts";
import { databaseTarget, wranglerTarget } from "./database-url.ts";

const { values } = parseArgs({
  options: {
    email: { type: "string" },
    plan: { type: "string" },
    staging: { type: "boolean", default: false },
    production: { type: "boolean", default: false },
  },
});
const email = parseEmail(values.email);
const plan = values.plan;
if (email === null || (plan !== "free" && plan !== "pro" && plan !== "business")) {
  console.error("Usage: yarn billing:set-plan --email you@example.com --plan free|pro|business [--production]");
  process.exit(1);
}

const target = databaseTarget();
const companies = findAdminCompanies(email, target.name);
if (companies.length === 0) throw new Error(`${email} isn't an admin of any company on the ${target.name} sign-in database`);

const wrangler = fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url));
for (const company of companies) {
  // Billing is in the shared database (target.url), as the owner.
  await withTransaction(target.url, (query) =>
    query(
      `INSERT INTO company_plans (org_id, plan_id, status, last_event_created) VALUES ($1, $2, 'active', extract(epoch FROM now())::bigint)
       ON CONFLICT (org_id) DO UPDATE SET plan_id = $2, status = 'active', last_event_created = extract(epoch FROM now())::bigint, updated_at = now()`,
      [company.id, plan],
    ),
  );
  // So the next tool call sees it, not the minute-old cached plan.
  spawnSync(process.execPath, [wrangler, "kv", "key", "delete", `org:${company.id}:plan`, "--binding", "CACHE", ...wranglerTarget(target.name)], {
    encoding: "utf8",
  });
  console.log(`${company.name}: now on ${plan} (comped, ${target.name})`);
}
