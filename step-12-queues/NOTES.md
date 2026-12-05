# Step 12 notes: Background work with Queues

**Live MCP URL:** https://learn-mcp-step-12.mujtabamcp.workers.dev/mcp (deployed 3 December 2026; live checks passed: see "Tested live")

Steps 7 to 11 still apply; see [TENANCY.md](TENANCY.md), which now lists the queue. As in step 11, this step connects to Neon without Hyperdrive (the account's free plan allows 10 Hyperdrive configs, all used by steps 6 to 10).

## Queues in plain words

- **Producer and consumer.** `bulk_import_orders` (the producer) puts messages on a queue and answers at once. The same Worker's `queue()` handler (the consumer) receives them later, in **batches**, in the background. No chat waits for it.
- **Batches.** The consumer gets up to 10 messages per call, or whatever arrived within 5 seconds. Each message holds up to 50 rows, so one call can handle 500 rows with few database round trips.
- **At least once.** A message can arrive more than once (after a timeout or a crash), so every write must be **idempotent**: doing it twice must equal doing it once.
- **Retries and a dead-letter queue.** A message whose handler fails is retried 3 times, waiting longer each time. After that it moves to a dead-letter queue (DLQ) instead of being lost.
- **Queue or Workflow.** Queues suit many independent pieces of work, like these batches. One job with ordered steps, waits and a status is a Workflow (step 13).

## What I built

| Piece | Where | What it does |
| --- | --- | --- |
| Queues | [wrangler.jsonc](wrangler.jsonc) | `learn-mcp-step-12-order-imports` (producer `ORDER_IMPORTS`, and consumer: batch 10, 5 s timeout, 3 retries 10 s apart, then the DLQ) and `learn-mcp-step-12-order-imports-dlq` (consumed by the same Worker). The names carry the step because a queue has one consumer Worker |
| Tables | [db/migrations/011_order_imports.sql](db/migrations/011_order_imports.sql) | `imports` (status `queued` → `done`, or `refused` / `failed`, with a reason) and `import_rows` (one outcome per CSV row, keyed `(org_id, import_id, row_no)`), both with forced RLS; `orders.import_id` records which import made an order |
| CSV checks | [src/imports/csv.ts](src/imports/csv.ts) | The exact header, 5 fields a row, at most 100,000 characters and 2,000 rows. Rows with one `order_ref` make one order, and messages of ≤50 rows never split an order |
| Writing the rows | [src/imports/process.ts](src/imports/process.ts) | One transaction per message: skips rows already recorded, validates each order, inserts it (prices from today's catalog), and records every row's outcome |
| Consumer | [src/imports/consumer.ts](src/imports/consumer.ts) | Validates the message, re-checks the envelope and the starter's authority, writes through the tenant router, and decides ack or retry |
| Tools | [src/tools/imports.ts](src/tools/imports.ts) | `bulk_import_orders` (admin only, not idempotent) and `get_import_status` (read-only; the caller's own imports; at most 10 failed rows spelled out, the rest counted by reason) |
| Sample | [samples/orders-sample.csv](samples/orders-sample.csv) | 10 rows forming 8 orders. Five orders are good (rows 1–5 and 10), and four rows are bad: an impossible date, an unknown customer, an unknown product, and quantity 0 |

## Decisions

- **Idempotent by design, three ways:**
  1. `import_rows` has one row per CSV row (primary key `org_id, import_id, row_no`), and rows already there are skipped.
  2. An order carries the `import_id` that created it, so a redelivered message recognises its own order instead of failing on the duplicate `order_ref`.
  3. Each message is **one transaction**: its orders and its `import_rows` commit together, so a crash can't leave an order without its record, or the reverse.

  The counts in `get_import_status` are counted from `import_rows`, never incremented, so a retry can't count twice. Tested: the same message delivered twice makes one order, and the import is `done` with 2 rows.
- **The tenant envelope is checked, not trusted.** Each message carries `{orgId, userId, requestId}` from the tool call that queued it, and before writing the consumer checks three things:
  1. **The import exists in that company and was started by that user.** It is read under RLS as that company. Tested: a message naming another company's import is acknowledged and logged, and nothing is written in either company.
  2. **The starter still has the right, now.** Their membership and role are re-read from D1 right before writing, never taken from when the import began. Removed, or demoted below admin, means the import is marked `refused`, with the reason, and stops. Tested both ways.
  3. **Writes go through the tenant router** (`forTenant`, RLS on), as for any tool.
- **What retries, and what doesn't:**
  - **A bad row isn't an error.** It's recorded as `failed` with a reason ("no customer with that email", "order_date … isn't a past YYYY-MM-DD date"), and the message is done.
  - **One bad line fails its whole order,** with the other lines marked "another row of this order is invalid", because a half order is worse than none.
  - **A malformed message,** or one naming an import that isn't there, is acknowledged and logged: retrying can never fix it.
  - **A database or network failure throws,** and the message is retried with `delaySeconds = 10 × attempts`. After the last retry it goes to the DLQ.
- **The DLQ finishes the import.** Its consumer, the same Worker, records those rows as failed ("couldn't be processed after several attempts; try importing these rows again"), so `get_import_status` shows the import finished and which rows to resend, instead of waiting for ever.
- **Admin only, and rate-limited.** Bulk import is a bigger blast radius than one order. Because it's a write tool, step 11's per-user rate limit also applies to it.
- **Prices from today's catalog,** as `create_order`. The CSV has no price column, so a file can't set its own prices.

## Looking ahead: file uploads

The CSV travels as text **inside the tool call**, so it passes through the model's context. That's why the limit is 100,000 characters and 2,000 rows. With MCP's experimental [File Uploads extension](https://github.com/modelcontextprotocol/experimental-ext-file-uploads), `bulk_import_orders` would change like this:
1. It would ask for an upload target instead of the text: a pre-signed URL to Cloudflare R2, under a key that starts with the company, `org:<orgId>:imports/<import_id>.csv`, made from the verified context.
2. The client would send the file there directly over HTTPS, so the bytes never pass through the model.
3. A small "upload finished" call, or an R2 event notification, would queue the import.
4. The consumer would read its rows from R2 in chunks, so the size limit could rise to whatever R2 and the batch size allow.

## Tests (`test/imports.test.ts`, 11)

- **CSV checks:** the exact header, five fields per row, the size limits, and quoted fields with commas and `""`. Batching keeps each order in one message of ≤50 rows.
- **Through the real local queue:**
  1. `bulk_import_orders` returns an import ID at once.
  2. `get_import_status` is polled until `done`: 3 rows imported and 4 failed, with the right reasons in row order.
  3. `get_order HIST-1` shows both lines.
  4. Members get 403, and a bad header is refused before anything is queued.
  5. Another user sees only their own imports.
- **The consumer on its own (`createMessageBatch`):**
  - a message delivered twice makes its order once;
  - a starter demoted, or removed, after queuing gets `refused` with the reason, and nothing is written;
  - a message naming another company's import is acknowledged, and nothing is written;
  - a malformed message is dropped, not retried;
  - a database failure is retried;
  - dead-lettered rows are recorded as failed and the import finishes.

The data matrix now covers `imports` and `import_rows` (16 company tables), and the tool-list test expects the two new tools.

## Branches

**Production:** the Neon branch `step-12` (`br-cold-heart-bdqo4qx0`, endpoint `ep-weathered-poetry-bd3iqunm`), made from `step-11` on 3 December 2026. **Development** uses the shared dev branch, where migration 011 was applied first (shared and dedicated databases).

## Run, test and deploy (with yarn)

```bash
cd step-12-queues
yarn install
cp .env.example .env
yarn db:migrate:all && yarn db:app-role && yarn db:migrate:local
yarn typecheck
yarn test
yarn dev                     # Wrangler runs the queue locally too

# production (step-12 branch; no Hyperdrive):
npx wrangler queues create learn-mcp-step-12-order-imports
npx wrangler queues create learn-mcp-step-12-order-imports-dlq
yarn db:migrate:all:production && yarn db:app-role:production
yarn db:create-dedicated --binding HYPERDRIVE_ENTERPRISE_1 --production
yarn db:migrate:remote
yarn deploy --secrets-file <JSON: BETTER_AUTH_SECRET, APP_DATABASE_URL, APP_DATABASE_URL_ENTERPRISE_1>
```

## Try it in Claude and ChatGPT

As an admin (Demo A), paste [samples/orders-sample.csv](samples/orders-sample.csv) and say:
1. "Import these past orders." The model calls `bulk_import_orders` and answers at once with an import ID.
2. "How's the import going?" Ask again until it says finished: 6 rows imported (5 orders) and 4 failed, each with its reason.
3. "Show me order HIST-1001." It has two lines, priced from today's catalog.
4. As a member, "import these orders" is refused with "Forbidden (403)".

**In the Cloudflare dashboard:** **Storage & databases → Queues → learn-mcp-step-12-order-imports** shows messages, consumer activity, and retried and failed messages. **…-dlq** shows anything that ran out of retries. The Worker's **Logs** show one line per message: `import message`, with its outcome and `requestId`.

Screenshots: `claude.png` and `chatgpt.png`, showing an import started and its finished status with the bad rows listed.

## Tested live (3 December 2026)

The queues `learn-mcp-step-12-order-imports` and `…-dlq` were created, migration 011 ran on the `step-12` production branch (shared and dedicated databases), and the Worker was deployed. The two demo accounts (sign-ins in the repo's git-ignored `.env.test-accounts`) connected through OAuth and were seeded. Then, on the live server:
- **Import:** `bulk_import_orders` with [samples/orders-sample.csv](samples/orders-sample.csv) answered at once with an import ID. The **live queue consumer** finished it within seconds: **6 rows imported, 4 failed**, with the right reasons ("2025-02-30" isn't a valid date, no customer with that email, no product named "Unicorn Food", quantity must be 1 to 10,000). The imported order has both its lines.
- **Isolation:** company B can see neither A's import nor its imported orders.
- **Earlier steps:** everything from steps 1 to 11 still passes (policies, widgets, skills, drafts, the rate limit).

## Resources this step shares, and why (free-plan limits)

- **No Hyperdrive.** The account's free plan allows 10 Hyperdrive configs, and steps 6 to 10 use 9 of them. So from step 11 the Worker connects to Neon's pooled endpoint, with the connection strings as Worker secrets (`APP_DATABASE_URL`, `APP_DATABASE_URL_ENTERPRISE_1`) for the least-privileged `stockroom_app` role, in place of a Hyperdrive binding. Row-level security, `forTenant` and the tenant router are unchanged; what is lost is Hyperdrive's connection pooling at the edge, so each transaction opens a fresh connection (slower, not less safe).
- **KV (`CACHE`).** One namespace is shared by steps 11 to 20, not a new one per step. Keys start with the company (`org:<orgId>:settings`, `:placement`, `:plan`), and with the shared sign-in database (from step 14) a company has the same ID in each step. So a cached entry written by one step can be read by another until it expires (60 seconds for placement, a few minutes for settings). No other company's data can appear, but one step's settings can briefly show in another. This isn't forced by a free-plan limit, so it can be fixed with a namespace per step.
- **What the step owns:** its Worker, its Neon branch, its Durable Object classes, its queues, and its rate-limit namespace.

The options for each limit are in [docs/costs-and-cleanup.md](../docs/costs-and-cleanup.md).
