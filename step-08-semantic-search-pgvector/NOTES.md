# Step 08 notes: Search by meaning with pgvector

**Live MCP URL:** https://learn-mcp-step-08.mujtabamcp.workers.dev/mcp (deployed 3 December 2026)

**Project defence (milestone 2):** _(video link to add)_

Everything from step 7 still applies (tenant context, router, shared and dedicated databases); see [TENANCY.md](TENANCY.md), which now lists the search tables and the step 8 isolation tests.

## What I built

| Piece | Where | What it does |
| --- | --- | --- |
| pgvector tables | [db/migrations/008_policies_and_vectors.sql](db/migrations/008_policies_and_vectors.sql) | `policy_documents` (one row per document, with the model that embedded it) and `policy_passages` (`org_id`, `document_id`, `line`, `content`, `embedding vector(1024)`), company in every key and in the foreign key, **forced RLS** with `USING` and `WITH CHECK`. Products gain `sku`, `description`, `description_embedding` and `embedding_model` |
| HNSW indexes | [db/migrations/009_vector_indexes.sql](db/migrations/009_vector_indexes.sql) | `vector_cosine_ops` on passages and product descriptions (see "Indexes" below for when they matter) |
| Embedders | [src/search/embedder.ts](src/search/embedder.ts) | `bge-m3` on Workers AI through the `AI` binding (batches of 50), and a deterministic **test embedder** (hashed words and letter triples) chosen by `EMBEDDER=test`. Both refuse any vector that isn't 1,024 finite numbers |
| Passages | [src/search/passages.ts](src/search/passages.ts) | One passage per rule (numbered, bulleted, or a paragraph), with the line it starts on. Limits: 20,000 characters, 100 rules, 2,000 characters per rule |
| Search | [src/search/policies.ts](src/search/policies.ts), [src/search/products.ts](src/search/products.ts) | Nearest three passages for the company and model, cut at the threshold; products by exact code (words) then by meaning |
| Tools | [src/tools/search.ts](src/tools/search.ts) | `search_sales_policy`, `find_products`, `list_policy_documents` (read-only), `add_policy_document` (admin only, destructive, idempotent) |
| Sample policies | [db/policies/](db/policies/) | Two companies: `wholesale` (new customers at most **10%**, repeat customers 15%) and `retail` (new customers at most **5%**, loyalty 8%), each with discounts, returns and credit terms |
| Scripts | [scripts/](scripts/) | `yarn embed`, `yarn eval:retrieval`, `yarn db:explain-search` |
| Question set | [evals/retrieval.json](evals/retrieval.json), [evals/baseline.json](evals/baseline.json) | 12 policy questions (5 answerable and 1 off-topic per company) and 6 product questions |
| CI | [.github/workflows/step-08-retrieval.yml](../.github/workflows/step-08-retrieval.yml) | Fresh Postgres with pgvector, all migrations, then the question set with the test embedder; fails below the baseline |

## In plain words

- **Passage**: one rule from a document, stored as one row with its document and line, so an answer can say "Discount rules, line 3".
- **Embedding**: bge-m3 turns a text into 1,024 numbers, so that texts with similar *meaning* get similar numbers, even with no words in common ("PO" and "purchase order").
- **Cosine distance** (`<=>`): how far apart two embeddings point. I report `similarity = 1 - distance`: 1 is the same meaning, around 0.45 is "unrelated" for this model.
- **Threshold and abstain**: the lowest similarity that counts as an answer. Below it, the tool returns no passages and `abstained: true`, and tells the model to say the policies don't cover the question. An honest "not covered" beats the closest wrong rule.
- **Same model for both sides**: each model has its own "map of meaning"; a distance between points on two maps means nothing. So every vector stores its model (`policy_documents.embedding_model`, `products.embedding_model`), and a search only compares vectors from the model that embedded the question. Test vectors and bge-m3 vectors can sit in one table without ever being compared.

## How a search stays inside one company

1. The company comes from the verified token (step 7's tenant context). No search tool takes a company ID.
2. The question is embedded **before** the database transaction opens, so a slow model call never holds a connection.
3. The search runs through the tenant router: `forTenant` on the company's own database (shared or dedicated), with `app.tenant_id` set for that transaction, so RLS applies.
4. The SQL also filters `WHERE p.org_id = $1` itself, so it is correct even without RLS (the data matrix's layer 2 checks this).
5. An enterprise company's passages are in its dedicated database: the same code, a different database.

## The question set: results and the threshold

`yarn eval:retrieval` loads both policy sets and the demo catalog into two throwaway companies, asks every question **as `stockroom_app` inside `forTenant`** (RLS on, as the Worker), and deletes the companies afterwards.

**bge-m3 (the real model), 3 December 2026:**

| Threshold | Found in top three (of 10) | Correct abstentions (of 2) |
| --- | --- | --- |
| 0.45 | 9 | 1 |
| 0.50 | 9 | 2 |
| **0.52 (chosen)** | **9** | **2** |
| 0.55 | 8 | 2 |
| 0.60 | 6 | 2 |
| 0.70 | 4 | 2 |

- The closest **off-topic** question ("What time does the store open on Sundays?") scored **0.499**. The lowest **expected** passage inside the top three scored **0.542** ("cheese and yogurt" → the Dairy rule). I put the threshold at **0.52**, halfway between. bge-m3's scores move by about 0.01 from run to run, so the gap is real but narrow. More off-topic questions would show whether it should rise.
- **The one miss:** "Can a loyalty card holder also get the clearance markdown on the same order?" should find retail discounts line 5 ("Store staff may not combine discounts: only the single largest discount applies"). It ranks fourth at any threshold, because the question and the rule share neither words nor obvious meaning ("markdown" and "loyalty" against "combine discounts"). That is what lesson 19.14 means by "what embeddings miss". I left the rule's wording as it is rather than tuning the document to pass the test.
- The same question, "Can I give a 15% discount to a brand-new customer?", returns **wholesale line 3 (at most 10%)** for one company and **retail line 3 (at most 5%)** for the other.

**The test embedder (CI):** 4 of 10 found and 2 of 2 abstentions at 0.20. It matches words, not meaning, so it misses paraphrases by design. In CI it guards the pipeline (splitting, line numbers, SQL, RLS, thresholds), not the model's quality, with no network and no cost.

**The gate:** [evals/baseline.json](evals/baseline.json) holds both models' numbers. `yarn eval:retrieval` exits 1 if either number drops below the baseline. `--update-baseline` records new numbers, on purpose, after a reviewed improvement.

## Search by words beside search by meaning

Product questions, top three, bge-m3 (`find_products`, threshold 0.5):

| Question | Meaning only | Hybrid (code by words, then meaning) |
| --- | --- | --- |
| "Do we stock BEV-GRT-100?" | ✅ | ✅ |
| "price of PNT-LEN-1" | ✅ | ✅ |
| "Is DRY-CHD-400 in the catalog?" | ❌ nothing above the threshold | ✅ exact code |
| "something that has to be kept cold in the fridge" | ✅ yogurt, cheese | ✅ |
| "milk that keeps without a fridge" | ✅ UHT milk | ✅ |
| "flour for making chapati" | ✅ atta | ✅ |

Hybrid search scored 6 of 6. Meaning alone scored 5 of 6 (4 of 6 on a second run, as scores shifted). A stock code is a string of letters, not a meaning, so I **kept hybrid search for products**: an exact code match (`sku = ANY(...)`) comes first, then the nearest descriptions. Policies stay meaning-only, because the question set has no codes in policy questions and gave no reason to add words there.

## Indexes, EXPLAIN and cost

`yarn db:explain-search` runs EXPLAIN ANALYZE on a policy search, as `stockroom_app` inside `forTenant`:

```
Limit (actual rows=3)
  ->  Sort  (top-N heapsort, 25kB)
        ->  Result
              One-Time Filter: (current_setting('app.tenant_id', true) = '<company>')   <- RLS
              ->  Nested Loop
                    ->  Seq Scan on policy_passages p (actual rows=16)
                          Filter: (org_id = '<company>')
                    ->  Index Scan using policy_documents_pkey on policy_documents d
```

- **At this size the HNSW index is not used**, even with sequential scans discouraged: the planner uses the `(org_id, …)` primary key, because the company filter already narrows the table to 16 rows and sorting 16 distances is cheaper than walking a graph. That is the right choice.
- **When HNSW starts to matter:** at tens of thousands of passages per search. Below that, an exact scan is fast and never misses a neighbour. HNSW is approximate. In a big shared table, an HNSW scan applies the company filter *after* finding neighbours, so a small company could get fewer than three rows back. pgvector 0.8's iterative scans (`SET LOCAL hnsw.iterative_scan = relaxed_order`) fix that, and a dedicated database avoids it entirely.
- **Storage:** one `vector(1024)` takes **4,104 bytes**. A passage row (vector plus about 100 characters) is about 4.3 KB, so **1,000 passages ≈ 4–5 MB**, plus about the same again for the HNSW index (16 rows took 192 kB before the index and 416 kB after; small tables are mostly page overhead). Neon's free plan has 0.5 GB per project.
- **Workers AI:** bge-m3 costs **$0.012 per million input tokens** (1,075 neurons per million). A rule is about 25 tokens, so embedding **1,000 passages ≈ 25,000 tokens ≈ 27 neurons ≈ $0.0003**. Every search embeds one question (about 15 tokens). The free allocation of 10,000 neurons a day covers about 9 million tokens a day: hundreds of thousands of searches.

## Choices I made

- **One passage per rule, not fixed-size chunks.** A rule is what people ask about and cite. Cutting by length splits a rule in half or glues two together, and the citation then points at the wrong line.
- **`line` is the line the rule starts on in the source document**, so "line 4" can be checked in the file itself.
- **Embedding happens outside the transaction**, so a slow model call never holds a database connection, and a model failure writes nothing.
- **`add_policy_document` replaces a document in one transaction**: delete the old version (its passages go by cascade), insert the new one. A search never sees half a document. It is `destructiveHint: true` (it replaces) and `idempotentHint: true` (the same call twice gives the same result).
- **The Worker can't change products.** `stockroom_app` gets `SELECT, INSERT, DELETE` on the two policy tables and nothing new on `products`; product embeddings are written by `yarn embed` as the owner.
- **Passages are data, not instructions.** The tool description, the result text and the server instructions all say so, because a policy document is text a person wrote, and could contain something written to look like an instruction.
- **`yarn embed` uses Wrangler's platform proxy** (`getPlatformProxy`) for the `AI` binding, so it works with your `wrangler login` and needs no API token in `.env`.

## Tests

- `test/search.test.ts`: splitting and line numbers, document limits, both embedders (deterministic, 1,024 numbers, fails loudly on a wrong size, batches of 50), stock codes, and the four tools over MCP (cited answer, abstention, product by code and by words, member refused with 403, add then replace, documents too large or empty).
- `tests/tenancy/search-isolation.test.ts`: A and C share the shared database, and B is dedicated. C's and B's passages are the nearest possible match for A's question, and A **abstains**. A product only C has never comes back for A. A query with no `WHERE` sees only A's rows. A can't plant a row for C (`WITH CHECK`). Replacing A's `pricing` leaves C's alone.
- `test/data-matrix.test.ts`: now covers `policy_documents` and `policy_passages` in every layer (13 company tables, all with forced RLS).

## Branches

**Production:** the Neon branch `step-08` (`br-noisy-grass-bdqunkiw`, endpoint `ep-noisy-voice-bd4jxkn5`), made from step-07 on 3 December 2026 through the Neon API, so it starts with that branch's schema and data. `DATABASE_URL_PRODUCTION` points at it, so the `:production` scripts now run (`yarn db:migrate:production` found it up to date), and `stockroom_app` has its own password there. Hyperdrive (caching off): `learn-mcp-step-08` (`261d5f6a2e534ded8822f4b98504c244`) and `learn-mcp-step-08-enterprise-1` (`76942b0a743140a18496e2e9c5643c86`) for the dedicated `stockroom_enterprise_1` database. **Development** (`yarn dev`, `yarn test`) still uses the shared dev branch `br-twilight-feather-bd4o3pqa`, which steps 5 to 10 all use for tests; that's where new migrations are tried first. A later step's migrations go to its own production branch, so this step's live server isn't affected while it is graded.

## Run, test and deploy (with yarn)

```bash
cd step-08-semantic-search-pgvector
yarn install
cp .env.example .env                      # secret + owner strings for step-08-dev and step-08
yarn db:migrate:all                       # every tenant database (001–009)
yarn db:app-role                          # stockroom_app logs in; its string goes to .env
yarn db:migrate:local                     # auth tables in the local D1
yarn typecheck
yarn test                                 # 166 tests (~5 minutes locally)

# your own data: sign up at http://localhost:8787 (yarn dev), then
yarn db:seed --email you@example.com
yarn embed --email you@example.com --policies wholesale
yarn embed --email colleague@example.com --policies retail   # a second company
yarn eval:retrieval                       # the measured run with bge-m3
yarn eval:retrieval --embedder test       # what CI runs
yarn db:explain-search

# production, once:
yarn db:migrate:all:production && yarn db:app-role:production
npx wrangler hyperdrive create learn-mcp-step-08 --caching-disabled --connection-string "<APP_DATABASE_URL_PRODUCTION>"
npx wrangler hyperdrive create learn-mcp-step-08-enterprise-1 --caching-disabled --connection-string "<APP_DATABASE_URL_PRODUCTION_HYPERDRIVE_ENTERPRISE_1>"
#   put both IDs in wrangler.jsonc
yarn db:migrate:remote
npx wrangler secret put BETTER_AUTH_SECRET
yarn deploy
yarn db:seed:production --email you@example.com
yarn embed:production --email you@example.com --policies wholesale
```

## Try it in Claude and ChatGPT

Connect as two users in two companies, one loaded with `wholesale` and one with `retail`:
1. **A policy question in your own words:** "A shop opened a bottle of oil and it leaks. Can they send it back?" The answer cites *Returns policy, line 4*.
2. **A question the policies don't answer:** "How many days of annual leave do warehouse staff get?" It must say the policies don't cover it, not guess.
3. **A product by meaning:** "What do we sell that has to stay in the fridge?" (yogurt and cheese), then "Is DRY-CHD-400 in the catalog?" (by code).
4. **The same question, two companies:** "Can I give a 15% discount to a brand-new customer?" Wholesale: no, at most 10% (Discount rules, line 3). Retail: no, at most 5% (Discount rules, line 3).
5. **As an admin:** "Add our delivery terms: 1. Karachi orders arrive within 24 hours. 2. Lahore orders take 3 days." Then "How long does Lahore delivery take?" As a member, adding a document is refused.

Screenshots: `claude.png` and `chatgpt.png`, each showing a cited policy answer and an abstention.
