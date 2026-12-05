/**
 * Loading a company's documents and catalog into the search tables: split,
 * embed, store. Used by `yarn embed`, `yarn eval:retrieval` and the tests.
 * (The add_policy_document tool does the same for one document, as the Worker.)
 *
 * Imports carry their .ts extension so Node can run this file directly too.
 */
import type { Query } from "../db/postgres";
import { type Embedder, toVector } from "./embedder.ts";
import { documentProblem, splitIntoPassages } from "./passages.ts";
import { replacePolicyDocument } from "./policies.ts";
import { productText } from "./products.ts";

export type PolicySource = { documentId: string; text: string };

/**
 * Splits each document into one passage per rule, embeds every passage, and
 * replaces the company's earlier version of each document. Embeds BEFORE
 * writing, so a model failure writes nothing.
 */
export async function loadPolicies(
  query: Query,
  args: { orgId: string; sources: PolicySource[]; embedder: Embedder; updatedBy: string },
): Promise<{ documents: number; passages: number }> {
  let passages = 0;
  for (const source of args.sources) {
    const split = splitIntoPassages(source.text, source.documentId);
    const problem = documentProblem(source.text, split);
    if (problem !== null) throw new Error(`${source.documentId}: ${problem}`);
    const vectors = await args.embedder.embed(split.passages.map((p) => p.content));
    await replacePolicyDocument(query, {
      orgId: args.orgId,
      documentId: source.documentId,
      title: split.title,
      model: args.embedder.model,
      updatedBy: args.updatedBy,
      passages: split.passages.map((p, i) => ({ ...p, vector: toVector(vectors[i]!) })),
    });
    passages += split.passages.length;
  }
  return { documents: args.sources.length, passages };
}

/**
 * Embeds the descriptions of a company's products that have none yet, or
 * were embedded by another model. Run as the owner: the Worker can't change products.
 */
export async function embedProducts(query: Query, orgId: string, embedder: Embedder): Promise<number> {
  const products = await query<{ product_id: string; name: string; sku: string | null; description: string | null }>(
    `SELECT product_id, name, sku, description FROM products
     WHERE org_id = $1 AND description IS NOT NULL
       AND (embedding_model IS DISTINCT FROM $2 OR description_embedding IS NULL)
     ORDER BY product_id`,
    [orgId, embedder.model],
  );
  if (products.length === 0) return 0;
  const vectors = await embedder.embed(products.map(productText));
  await query(
    `UPDATE products AS p SET description_embedding = t.embedding::vector, embedding_model = $2
     FROM unnest($3::bigint[], $4::text[]) AS t(product_id, embedding)
     WHERE p.org_id = $1 AND p.product_id = t.product_id`,
    [orgId, embedder.model, products.map((p) => p.product_id), vectors.map(toVector)],
  );
  return products.length;
}
