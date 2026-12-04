/**
 * Shows how Postgres runs a policy search, as stockroom_app inside forTenant:
 * EXPLAIN ANALYZE with the default plan, then with sequential scans
 * discouraged, then the table's size. Loads a throwaway company first and
 * deletes it after.  yarn db:explain-search
 */
import { withTransaction } from "../src/db/postgres.ts";
import { forTenant } from "../src/db/tenant.ts";
import { testEmbedder, toVector } from "../src/search/embedder.ts";
import { loadPolicies } from "../src/search/load.ts";
import { databaseTarget } from "./database-url.ts";
import { readPolicySet } from "./policy-sets.ts";
const target = databaseTarget([]);
const app = process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE!;
const e = testEmbedder();
const org = "eval-explain";
// Owner work: load and clean up the throwaway company.
const clean = () => withTransaction(target.url, (q) => q("DELETE FROM policy_documents WHERE org_id = $1", [org]));
await clean();
await withTransaction(target.url, (q) => loadPolicies(q, { orgId: org, sources: readPolicySet("wholesale"), embedder: e, updatedBy: "explain" }));
const [v] = await e.embed(["Can I give a 15% discount to a new customer?"]);
const sql = `EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF, SUMMARY OFF)
 SELECT p.document_id, p.line FROM policy_passages AS p
 JOIN policy_documents AS d ON d.org_id = p.org_id AND d.document_id = p.document_id
 WHERE p.org_id = $1 AND d.embedding_model = $3 ORDER BY p.embedding <=> $2::vector LIMIT 3`;
for (const forceIndex of [false, true]) {
  const plan = await forTenant({ connectionString: app, orgId: org }, async (q) => {
    if (forceIndex) await q("SET LOCAL enable_seqscan = off");
    return q<{ "QUERY PLAN": string }>(sql, [org, toVector(v!), e.model]);
  });
  console.log(forceIndex ? "\n-- seq scans discouraged:" : "-- default plan:");
  console.log(plan.map((r) => r["QUERY PLAN"]).filter((l) => !l.includes("Sort Key") && !l.includes("Buffers")).join("\n"));
}
const [size] = await withTransaction(target.url, (q) => q("SELECT count(*)::int AS rows, pg_size_pretty(pg_total_relation_size('policy_passages')) AS total, pg_column_size($1::vector) AS one_vector FROM policy_passages", [toVector(v!)]));
console.log("\n", size);
await clean();
