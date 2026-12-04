/**
 * Finding products by meaning ("something to keep cold"), and by words for
 * the one thing embeddings are bad at: exact codes (BEV-GRT-100). A code
 * is a string of letters, not a meaning, so two codes one character apart can
 * embed close together, and the right one may not come first. NOTES.md has
 * the question-set numbers that decided to keep both (hybrid search).
 *
 * Only type imports here, so the Node scripts use this file too.
 */
import type { Query } from "../db/postgres";

export type ProductHit = {
  name: string;
  sku: string | null;
  category: string;
  list_price: number;
  description: string | null;
  /** 1 - cosine distance, or null for an exact code match. */
  similarity: number | null;
  matched_by: "code" | "meaning";
};

export type ProductSearchMode = "hybrid" | "meaning";

/** Stock codes look like BEV-GRT-100: three letters, three letters, a size. */
const CODE = /\b[a-z]{3}-[a-z]{3}-[0-9a-z]{1,6}\b/gi;

export function codesIn(text: string): string[] {
  return [...new Set((text.match(CODE) ?? []).map((code) => code.toUpperCase()))];
}

/** The text embedded for a product: what a person would read about it, code included. */
export function productText(p: { name: string; sku: string | null; description: string | null }): string {
  return `${p.name}${p.sku ? ` (${p.sku})` : ""}: ${p.description ?? ""}`.trim();
}

const COLUMNS = `p.name, p.sku, c.name AS category, p.list_price::float8 AS list_price, p.description`;

export async function findProducts(
  query: Query,
  args: {
    orgId: string;
    text: string;
    vector: string;
    model: string;
    threshold: number;
    limit: number;
    mode?: ProductSearchMode;
  },
): Promise<ProductHit[]> {
  const hits: ProductHit[] = [];
  // 1. By words: an exact stock code in the question is the strongest signal there is.
  const codes = (args.mode ?? "hybrid") === "hybrid" ? codesIn(args.text) : [];
  if (codes.length > 0) {
    const exact = await query<Omit<ProductHit, "similarity" | "matched_by">>(
      `SELECT ${COLUMNS} FROM products AS p
       JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
       WHERE p.org_id = $1 AND p.sku = ANY($2::text[]) ORDER BY p.sku`,
      [args.orgId, codes],
    );
    hits.push(...exact.map((row) => ({ ...row, similarity: null, matched_by: "code" as const })));
  }
  // 2. By meaning: the nearest descriptions, above the threshold.
  const near = await query<Omit<ProductHit, "matched_by">>(
    `SELECT ${COLUMNS}, (1 - (p.description_embedding <=> $2::vector))::float8 AS similarity
     FROM products AS p
     JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
     WHERE p.org_id = $1 AND p.embedding_model = $3
     ORDER BY p.description_embedding <=> $2::vector
     LIMIT $4`,
    [args.orgId, args.vector, args.model, args.limit],
  );
  for (const row of near) {
    const similarity = Math.round(row.similarity! * 10_000) / 10_000;
    if (similarity < args.threshold || hits.some((h) => h.name === row.name)) continue;
    hits.push({ ...row, similarity, matched_by: "meaning" });
  }
  return hits.slice(0, args.limit);
}
