-- 009: HNSW indexes for nearest-neighbour search.
--
-- Without an index, a search reads every one of the company's passages and
-- sorts them by distance (exact, and fine for hundreds of rows: EXPLAIN in
-- NOTES.md shows a sequential scan and a top-N sort). HNSW builds a graph of
-- near neighbours, so a search visits a few hundred vectors instead of all of
-- them: approximate (it can miss a true neighbour), but fast on large tables.
--
-- vector_cosine_ops: the index must use the same distance as the queries (<=>).
--
-- At this size the planner rightly ignores these indexes; they start to pay
-- off at tens of thousands of passages. Every search also filters by company
-- (WHERE org_id = ... and RLS), and an HNSW scan applies that filter AFTER
-- finding neighbours, so a small company in a big shared table could get too
-- few rows back. pgvector 0.8's iterative scans fix that (hnsw.iterative_scan,
-- set per transaction when needed); a dedicated database avoids it entirely.

CREATE INDEX policy_passages_embedding_hnsw
  ON policy_passages USING hnsw (embedding vector_cosine_ops);

CREATE INDEX products_description_embedding_hnsw
  ON products USING hnsw (description_embedding vector_cosine_ops);
