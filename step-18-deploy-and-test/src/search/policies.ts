/**
 * Policy passages in Postgres: search, replace and list. Every function runs
 * inside a TenantDatabase.run() transaction (the company set, RLS on) for the
 * Worker, or inside an owner transaction for `yarn embed`, and every
 * statement ALSO filters by org_id itself, so it is correct even without RLS.
 *
 * Only type imports here, so the Node scripts use this file too.
 */
import type { Query } from "../db/postgres";

export type PolicyHit = {
  document_id: string;
  title: string;
  line: number;
  content: string;
  /** 1 - cosine distance: 1 is the same direction, 0 unrelated. */
  similarity: number;
};

export type PolicySearch = {
  /** The passages at or above the threshold, nearest first (at most `limit`). */
  passages: PolicyHit[];
  /** True when nothing was close enough: the policies don't answer this. */
  abstained: boolean;
  /** The best similarity found, kept for the eval and the logs even when abstaining. */
  best: number | null;
};

/** How many passages a search returns at most. */
export const POLICY_RESULTS = 3;

/**
 * The nearest passages to a question's embedding, for ONE company and ONE
 * model, cut at the threshold. Below it, abstain: an honest "not covered"
 * beats the closest wrong rule.
 */
export async function searchPolicies(
  query: Query,
  args: { orgId: string; vector: string; model: string; threshold: number; limit?: number },
): Promise<PolicySearch> {
  const rows = await query<PolicyHit>(
    `SELECT p.document_id, d.title, p.line, p.content,
            (1 - (p.embedding <=> $2::vector))::float8 AS similarity
     FROM policy_passages AS p
     JOIN policy_documents AS d ON d.org_id = p.org_id AND d.document_id = p.document_id
     WHERE p.org_id = $1 AND d.embedding_model = $3
     ORDER BY p.embedding <=> $2::vector
     LIMIT $4`,
    [args.orgId, args.vector, args.model, args.limit ?? POLICY_RESULTS],
  );
  const passages = rows
    .map((row) => ({ ...row, similarity: Math.round(row.similarity * 10_000) / 10_000 }))
    .filter((row) => row.similarity >= args.threshold);
  return { passages, abstained: passages.length === 0, best: rows[0]?.similarity ?? null };
}

export type NewDocument = {
  orgId: string;
  documentId: string;
  title: string;
  model: string;
  updatedBy: string;
  passages: { line: number; content: string; vector: string }[];
};

/**
 * Replaces a document: the old version and its passages (by cascade) go, the
 * new one comes in. Run it in ONE transaction, so a search never sees half a
 * document, and a failure leaves the old version in place.
 */
export async function replacePolicyDocument(query: Query, doc: NewDocument): Promise<{ replaced: boolean }> {
  const removed = await query(
    "DELETE FROM policy_documents WHERE org_id = $1 AND document_id = $2 RETURNING document_id",
    [doc.orgId, doc.documentId],
  );
  await query(
    `INSERT INTO policy_documents (org_id, document_id, title, embedding_model, passage_count, updated_by)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [doc.orgId, doc.documentId, doc.title, doc.model, doc.passages.length, doc.updatedBy],
  );
  // One statement for every passage: three parallel arrays, unnested into rows.
  await query(
    `INSERT INTO policy_passages (org_id, document_id, line, content, embedding)
     SELECT $1, $2, t.line, t.content, t.embedding::vector
     FROM unnest($3::int[], $4::text[], $5::text[]) AS t(line, content, embedding)`,
    [
      doc.orgId,
      doc.documentId,
      doc.passages.map((p) => p.line),
      doc.passages.map((p) => p.content),
      doc.passages.map((p) => p.vector),
    ],
  );
  return { replaced: removed.length > 0 };
}

export type PolicyDocumentSummary = {
  document_id: string;
  title: string;
  passage_count: number;
  embedding_model: string;
  updated_at: string;
};

export function listPolicyDocuments(query: Query, orgId: string): Promise<PolicyDocumentSummary[]> {
  return query<PolicyDocumentSummary>(
    `SELECT document_id, title, passage_count, embedding_model,
            to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at
     FROM policy_documents WHERE org_id = $1 ORDER BY document_id`,
    [orgId],
  );
}
