/**
 * Moves a company between tiers in the tenants directory (shared database):
 *
 *   yarn db:set-tier --org <orgId> --tier enterprise --binding HYPERDRIVE_ENTERPRISE_1
 *   yarn db:set-tier --org <orgId> --tier shared
 *   (add --production for the step-15 branch and the deployed Worker's KV)
 *
 * This is an operator's job, run as the owner from your machine; the Worker
 * can only read the directory. It changes WHERE the router sends the company.
 * It does not move existing rows: do that first (or start the company empty).
 * The router's cached answer (org:<orgId>:placement in KV) is cleared, so the
 * change applies on the next request.
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import pg from "pg";
import { databaseTarget, dedicatedTargets, wranglerTarget } from "./database-url.ts";

const { values } = parseArgs({
  options: {
    org: { type: "string" },
    tier: { type: "string" },
    binding: { type: "string" },
    staging: { type: "boolean", default: false },
    production: { type: "boolean", default: false },
  },
});

const orgId = values.org ?? "";
if (!/^[A-Za-z0-9_-]{1,64}$/.test(orgId) || orgId === "demo") throw new Error("--org must be a company ID");
const tier = values.tier;
if (tier !== "shared" && tier !== "enterprise") throw new Error("--tier must be shared or enterprise");
const target = databaseTarget();

let binding: string | null = null;
if (tier === "enterprise") {
  binding = values.binding ?? "";
  if (!dedicatedTargets(target.name).some((d) => d.binding === binding)) {
    throw new Error(`No dedicated database ${binding} in .env. Run yarn db:create-dedicated --binding ${binding} first.`);
  }
}

const client = new pg.Client({ connectionString: target.url });
await client.connect();
try {
  if (tier === "shared") {
    await client.query("DELETE FROM tenants WHERE org_id = $1", [orgId]);
  } else {
    await client.query(
      `INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, 'enterprise', $2)
       ON CONFLICT (org_id) DO UPDATE SET tier = EXCLUDED.tier,
         database_binding = EXCLUDED.database_binding, updated_at = now()`,
      [orgId, binding],
    );
  }
} finally {
  await client.end();
}
console.log(`Company ${orgId} is now on the ${tier} tier${binding ? ` (${binding})` : ""}.`);

// Clear the router's cached placement (local KV for dev, the real one for production).
const wrangler = fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url));
const result = spawnSync(
  process.execPath,
  [wrangler, "kv", "key", "delete", `org:${orgId}:placement`, "--binding", "CACHE", ...wranglerTarget(target.name)],
  { encoding: "utf8" },
);
console.log(result.status === 0 ? "Cleared the cached placement." : "Couldn't clear the cache; it expires within a minute.");
