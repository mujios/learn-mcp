/**
 * Measures retrieval with the fixed question set (evals/retrieval.json).
 *
 *   yarn eval:retrieval                      bge-m3 on Workers AI (the measured run)
 *   yarn eval:retrieval --embedder test      the offline test embedder (CI)
 *   ... --update-baseline                    record today's numbers as the new floor
 *
 * It loads each company's policies (db/policies/<company>/) and the demo
 * catalog into two throwaway companies on the dev branch, then asks every
 * question the way the Worker does: as stockroom_app, inside forTenant, so
 * row-level security is on. It reports:
 *   found in top three    answerable questions whose expected passage came back
 *   correct abstentions   off-topic questions where the search said "not covered"
 * and a threshold sweep, to show where the threshold should sit. It exits 1
 * if either number is below evals/baseline.json for this model, so a change
 * that makes retrieval worse fails the build. The throwaway companies are
 * deleted at the end, whatever happens.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { copyDemoCompany } from "../src/db/demo.ts";
import { withTransaction } from "../src/db/postgres.ts";
import { forTenant } from "../src/db/tenant.ts";
import { toVector } from "../src/search/embedder.ts";
import { embedProducts, loadPolicies } from "../src/search/load.ts";
import { searchPolicies } from "../src/search/policies.ts";
import { type ProductSearchMode, findProducts } from "../src/search/products.ts";
import { databaseTarget } from "./database-url.ts";
import { scriptEmbedder } from "./embedders.ts";
import { readPolicySet } from "./policy-sets.ts";

type Expected = { document: string; line: number } | "abstain";
type QuestionSet = {
  policy_questions: { company: string; question: string; expect: Expected }[];
  product_questions: { company: string; question: string; expect: string[]; kind: "code" | "meaning" }[];
};
type Baseline = Record<string, { threshold: number; found_top3: number; abstained_correctly: number }>;

const { values } = parseArgs({
  options: { embedder: { type: "string" }, "update-baseline": { type: "boolean", default: false } },
});

const QUESTIONS = new URL("../evals/retrieval.json", import.meta.url);
const BASELINE = new URL("../evals/baseline.json", import.meta.url);
const set = JSON.parse(readFileSync(QUESTIONS, "utf8")) as QuestionSet;
const target = databaseTarget([]);
const appUrl = process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE;
if (!appUrl || appUrl.includes("PASSWORD@HOST")) throw new Error("Run yarn db:app-role first: the eval searches as stockroom_app.");

/** One throwaway company per policy set, so the eval never touches a real company. */
const companies = [...new Set(set.policy_questions.map((q) => q.company))];
const orgOf = (company: string) => `eval-${company}`;
const EVAL_TABLES = [
  "policy_passages", "policy_documents", "order_items", "orders", "customers", "products", "categories",
  "staging.flat_sales",
];
const cleanUp = () =>
  withTransaction(target.url, async (query) => {
    for (const table of EVAL_TABLES) {
      await query(`DELETE FROM ${table} WHERE org_id = ANY($1)`, [companies.map(orgOf)]);
    }
  });

const { embedder, dispose } = await scriptEmbedder(values.embedder);
try {
  console.log(`Retrieval eval: ${embedder.model}, dev branch (${target.endpoint})\n`);
  await cleanUp();
  for (const company of companies) {
    await withTransaction(target.url, async (query) => {
      await copyDemoCompany(query, orgOf(company));
      await loadPolicies(query, { orgId: orgOf(company), sources: readPolicySet(company), embedder, updatedBy: "eval" });
      await embedProducts(query, orgOf(company), embedder);
    });
  }

  // --- Policies: every question, its nearest three, as the Worker would see them.
  const questionVectors = (await embedder.embed(set.policy_questions.map((q) => q.question))).map(toVector);
  const runs = await Promise.all(
    set.policy_questions.map((q, i) =>
      forTenant({ connectionString: appUrl, orgId: orgOf(q.company) }, (query) =>
        // Threshold below any similarity: keep all three, and apply thresholds below.
        searchPolicies(query, { orgId: orgOf(q.company), vector: questionVectors[i]!, model: embedder.model, threshold: -2 }),
      ),
    ),
  );

  const score = (threshold: number) => {
    let found = 0;
    let abstained = 0;
    const lines: string[] = [];
    set.policy_questions.forEach((q, i) => {
      const kept = runs[i]!.passages.filter((p) => p.similarity >= threshold);
      if (q.expect === "abstain") {
        const ok = kept.length === 0;
        if (ok) abstained++;
        lines.push(`${ok ? "PASS" : "FAIL"}  [${q.company}] ${q.question}\n      expected abstain; best ${runs[i]!.best?.toFixed(3)}${ok ? "" : ` -> returned ${kept[0]!.document_id}:${kept[0]!.line}`}`);
        return;
      }
      const expected = q.expect;
      const rank = kept.findIndex((p) => p.document_id === expected.document && p.line === expected.line);
      if (rank !== -1) found++;
      const top = runs[i]!.passages.map((p) => `${p.document_id}:${p.line} ${p.similarity.toFixed(3)}`).join(", ");
      lines.push(`${rank !== -1 ? "PASS" : "FAIL"}  [${q.company}] ${q.question}\n      expected ${expected.document}:${expected.line}${rank !== -1 ? ` at rank ${rank + 1}` : ""}; top three: ${top}`);
    });
    return { found, abstained, lines };
  };

  const answerable = set.policy_questions.filter((q) => q.expect !== "abstain").length;
  const offTopic = set.policy_questions.length - answerable;
  const result = score(embedder.policyThreshold);
  console.log(result.lines.join("\n"));
  console.log(
    `\nThreshold ${embedder.policyThreshold}: found in top three ${result.found}/${answerable}, ` +
      `correct abstentions ${result.abstained}/${offTopic}\n`,
  );

  console.log("Threshold sweep (found / abstained):");
  const sweep: string[] = [];
  for (let t = 0.1; t <= 0.85 + 1e-9; t += 0.05) {
    const s = score(Number(t.toFixed(2)));
    sweep.push(`  ${t.toFixed(2)}: ${s.found}/${answerable} found, ${s.abstained}/${offTopic} abstained`);
  }
  console.log(sweep.join("\n"));

  // --- Products: search by meaning alone, then hybrid (codes by words + meaning).
  console.log("\nProducts (meaning only vs hybrid):");
  const productVectors = (await embedder.embed(set.product_questions.map((q) => q.question))).map(toVector);
  const productScore: Record<ProductSearchMode, number> = { meaning: 0, hybrid: 0 };
  for (const [i, q] of set.product_questions.entries()) {
    const marks: string[] = [];
    for (const mode of ["meaning", "hybrid"] as const) {
      const hits = await forTenant({ connectionString: appUrl, orgId: orgOf(q.company) }, (query) =>
        findProducts(query, {
          orgId: orgOf(q.company),
          text: q.question,
          vector: productVectors[i]!,
          model: embedder.model,
          threshold: embedder.productThreshold,
          limit: 3,
          mode,
        }),
      );
      const ok = hits.some((h) => h.sku !== null && q.expect.includes(h.sku));
      if (ok) productScore[mode]++;
      marks.push(`${mode} ${ok ? "PASS" : "FAIL"} (${hits.map((h) => h.sku).join(", ") || "nothing"})`);
    }
    console.log(`  [${q.kind}] ${q.question}\n      ${marks.join("; ")}`);
  }
  const products = set.product_questions.length;
  console.log(`  meaning only: ${productScore.meaning}/${products}; hybrid: ${productScore.hybrid}/${products}`);

  // --- The gate: never below the recorded baseline for this model.
  const baseline: Baseline = existsSync(BASELINE) ? (JSON.parse(readFileSync(BASELINE, "utf8")) as Baseline) : {};
  const now = { threshold: embedder.policyThreshold, found_top3: result.found, abstained_correctly: result.abstained };
  if (values["update-baseline"]) {
    baseline[embedder.model] = now;
    writeFileSync(BASELINE, `${JSON.stringify(baseline, null, 2)}\n`);
    console.log(`\nBaseline for ${embedder.model} updated.`);
  } else {
    const floor = baseline[embedder.model];
    if (floor === undefined) {
      console.log(`\nNo baseline for ${embedder.model} yet: run again with --update-baseline to record one.`);
    } else if (now.found_top3 < floor.found_top3 || now.abstained_correctly < floor.abstained_correctly) {
      console.error(
        `\nFAILED: retrieval got worse than the baseline (found ${floor.found_top3}, ` +
          `abstained ${floor.abstained_correctly}).`,
      );
      process.exitCode = 1;
    } else {
      console.log(`\nOK: at or above the baseline (found ${floor.found_top3}, abstained ${floor.abstained_correctly}).`);
    }
  }
} finally {
  await cleanUp().catch((error: Error) => console.error(`Clean-up failed: ${error.message}`));
  await dispose();
}
