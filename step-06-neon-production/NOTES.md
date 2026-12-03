# Step 06 notes: Production data tools on Neon: Hyperdrive, writes and row-level security

**Live MCP URL:** https://learn-mcp-step-06.mujtabamcp.workers.dev/mcp (deployed 3 December 2026)

## What I built

The step 5 sales server, made ready for production:

| Piece | Where | What it does |
| --- | --- | --- |
| Hyperdrive | [wrangler.jsonc](wrangler.jsonc) | The Worker reaches Neon through Hyperdrive, which keeps warm connections near Neon. Query caching is **off** |
| `stockroom_app` | [db/migrations/005_least_privilege_role.sql](db/migrations/005_least_privilege_role.sql) | The role the Worker connects as: read the business tables, add orders, nothing else |
| Row-level security | [db/migrations/006_row_level_security.sql](db/migrations/006_row_level_security.sql) | `ENABLE` + `FORCE` on all 9 company tables, `USING` and `WITH CHECK` on `app.tenant_id` |
| `forTenant` | [src/db/tenant.ts](src/db/tenant.ts) | The only way tools reach the database: a transaction with the company set from the verified token |
| New tools | [src/tools/orders.ts](src/tools/orders.ts) | `list_orders` (filters, cursor pages), `get_sales_summary` (by month, product or customer), `create_order` (validated, one transaction) |
| Data matrix | [test/data-matrix.test.ts](test/data-matrix.test.ts) | Acts as one company against every table and every tool, in three separate layers |

The step 5 tools (`describe_schema`, `answer_business_question`, `compare_designs`) and the step 4 sign-in are unchanged, except that they now run through `forTenant`. This step has its own D1 sign-in database (`learn-mcp-step-06-auth`).

## Hyperdrive, and what pooling changes

Opening a Postgres connection is slow: a TCP connection, TLS, then a password exchange, all before the first query. Measured from my machine, each fresh connection to Neon took **2.5 to 5 seconds**. A Worker can't keep a connection between requests, so without help every tool call would pay that.

Hyperdrive runs in Cloudflare's network and keeps a pool of connections to Neon already open. The Worker's `pg` client connects to Hyperdrive (fast, close by), and Hyperdrive hands its query to a warm connection near Neon. Each request still makes a fresh `pg` client, but the expensive part is gone. Hyperdrive gets Neon's **direct** endpoint, not the `-pooler` one, because it does the pooling itself.

**Query caching is off** (`--caching-disabled`), as lesson 19.9 warns. Hyperdrive's cache is keyed by the SQL text and its parameters. With row-level security, the same `SELECT … FROM orders` gives different rows depending on `app.tenant_id`, which was set by a *separate* statement earlier in the transaction. A cache that sees only the query text could serve company A's cached rows to company B. Our queries also pass `org_id` as `$1`, which would change the cache key, but correctness shouldn't rest on that, so the cache is off.

`set_config('app.tenant_id', $1, true)` is **local to the transaction**. That matters with a pool: when a transaction ends, the setting ends with it. The next request on the same pooled connection starts with no company, and sees nothing until `forTenant` sets one.

Locally (`yarn dev`, `yarn test`) there is no Hyperdrive. Wrangler connects straight to the dev branch using `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` from `.env`, which is why the local tests are slow and have a 60-second timeout.

## Two roles

| Role | Used by | Can |
| --- | --- | --- |
| `neondb_owner` | `yarn db:migrate`, `yarn db:seed`, the tests' setup | Owns the tables, changes the schema, bypasses RLS (`BYPASSRLS`, from Neon). Never given to the Worker. Gave up its own `TRUNCATE` |
| `stockroom_app` | The Worker (through Hyperdrive) | `SELECT` on the 5 business tables and `staging.flat_sales`, `INSERT` on `orders` and `order_items`, and the order ID sequence. No `UPDATE`, `DELETE`, `TRUNCATE`, `CREATE`, no `BYPASSRLS` |

Migration 005 creates `stockroom_app` with `NOLOGIN` and no password. `yarn db:app-role` gives it `LOGIN` and a fresh 32-byte random password, and writes its connection string into `.env`. The password never appears in a committed file or on screen. Running it again rotates the password.

## Row-level security

Every table with an `org_id` (the 5 business tables and the 4 staging tables) has:

```sql
ALTER TABLE … ENABLE ROW LEVEL SECURITY;
ALTER TABLE … FORCE ROW LEVEL SECURITY;      -- applies to the owner too
CREATE POLICY tenant_isolation ON … FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
```

- **Fails closed.** With no company set, `current_setting(…, true)` is `NULL`, `org_id = NULL` is never true, and every table looks empty. The matrix checks this on every table.
- **`forTenant(ctx, fn)`** opens a transaction (`READ ONLY` for reading tools), runs `SELECT set_config('app.tenant_id', $1, true)` with the company from the verified token as a *parameter*, runs the tool's queries, and commits. Every tool uses it. The SQL still says `WHERE org_id = $1` as well. Two guards, and the matrix tests each one on its own.

### Closing the gaps from lesson 19.10
- **"Not found" looks the same either way.** `create_order` with another company's customer gives exactly the same error as an email that doesn't exist at all (a test compares the two messages). The cursor in `list_orders` holds only a date and an order reference, and every page re-applies the company filter.
- **No way around RLS for `stockroom_app`.** It has no `BYPASSRLS`. No `SECURITY DEFINER` function in our schemas is executable by it, and none can be by default (`EXECUTE` is revoked from `PUBLIC`, now and by default privileges). It can't read any view that isn't `security_invoker`, or any materialized view. The matrix checks all of these in the catalog.
- **`TRUNCATE`.** Row-level security doesn't apply to `TRUNCATE`, so it would empty a table for every company at once. `stockroom_app` was never granted it, and the owner revoked its own (`REVOKE TRUNCATE … FROM CURRENT_USER`). The matrix checks that both are refused.
- **Rows stay out of logs and errors.** Database errors are logged with the tool name and message only, and the model gets a generic "try again" message. No row values are ever logged.

## The tools

| Tool | Notes |
| --- | --- |
| `list_orders` | Newest first. Filters: `from`, `to`, part of a `customer` name, part of a `product` name (`%` and `_` are matched literally). Paging is **keyset**: the cursor is the last row's `(order_date, order_ref)`, base64url-encoded, and the next page is `WHERE (order_date, order_ref) < cursor`. Unlike `OFFSET`, a new order arriving between pages can't make you skip or repeat one. Up to 25 a page. An invalid cursor gets a recoverable error |
| `get_sales_summary` | `by: month, product or customer`, with optional dates and limit. It reuses the fixed queries behind `answer_business_question` (`monthly_revenue`, `top_products`, `best_customers`) and adds a revenue total |
| `create_order` | Customer email plus 1 to 20 lines of `{product, quantity 1–10,000}`, each product listed once, and an optional date. In **one transaction**: find the customer and products (in this company only), insert the order, insert each line with `unit_price` taken from `products.list_price` *in the same statement* (the step 5 "copy on purpose"; the caller never sends a price). An unknown customer or product returns a recoverable error and saves nothing. Annotations: `readOnlyHint: false`, `destructiveHint: false` (it only adds), `idempotentHint: false` (twice makes two orders) |

An order's reference is `SO-<date>-<6 random characters>`, so concurrent orders can't collide on a "next number". `UNIQUE (org_id, order_ref)` is the backstop.

## The data matrix, and the three planted bugs

The matrix acts as company A against company B, which holds a marker customer, order and spreadsheet row. It tests each layer on its own, so a bug in one can't hide behind another:

1. **The database (RLS alone).** As `stockroom_app`, every table shows exactly A's rows. With no company set, every table is empty. Writing a row for B is refused by `WITH CHECK`. `UPDATE`, `DELETE`, `TRUNCATE`, `INSERT` into read-only tables and `CREATE` are all refused. The owner can't `TRUNCATE`. The catalog shows every company table forced, with `USING` and `WITH CHECK` on `app.tenant_id`, and no definer functions or unsafe views.
2. **The code (SQL alone).** Every question, comparison, `list_orders` and `describe_schema` runs twice: as the owner, who bypasses RLS, and under RLS. The answers must be identical, so a query missing its `WHERE org_id` shows up as extra rows.
3. **The tools (end to end over MCP as A).** Every tool and every question never shows B's marker. A sees its own data through the tools, and A can't order for B's customer.

I planted each bug, ran the full matrix (60 tests), then removed it:

| Planted bug | What I changed | Caught by | Result |
| --- | --- | --- | --- |
| 1. A tool with no `WHERE` | `compare_designs` `customer_cities`: `WHERE org_id = $1` became `WHERE $1 IS NOT NULL` | Layer 2: `compare_designs customer_cities` | **1 failed**, 59 passed. Layer 3 still passed, because RLS hid the leak from the tool. That's the point of testing the layers separately: without layer 2, this bug would have shipped silently behind RLS |
| 2a. A policy without `WITH CHECK` | `orders` policy: `USING` only | Layer 1: the catalog check | **1 failed**. The write test still passed: for a `FOR ALL` policy with no `WITH CHECK`, Postgres reuses the `USING` expression for writes. So the catalog check is what catches it, before someone changes `USING` |
| 2b. A policy whose `WITH CHECK` checks nothing | `orders` policy: `WITH CHECK (true)` | Layer 1: the write test **and** the catalog check | **2 failed**. A really did insert an order for B |
| 3. A query outside `forTenant` | `list_orders` used a plain transaction | Layer 3: "A sees its own data through the tools" | **1 failed**. It failed closed: with no company set, the tool saw no orders at all, so it leaked nothing but broke |

After removing all of them: **107 of 107 tests pass**.

## Branches

**Production:** the Neon branch `step-06` (`br-ancient-shadow-bdqq780g`, endpoint `ep-crimson-silence-bdtfzkq4`), made from step-05 on 3 December 2026 through the Neon API, so it starts with that branch's schema and data. `DATABASE_URL_PRODUCTION` points at it, so the `:production` scripts now run (`yarn db:migrate:production` found it up to date), and `stockroom_app` has its own password there. Hyperdrive (caching off): `learn-mcp-step-06` (`47534b780ecb41f4be24167e830001ab`). **Development** (`yarn dev`, `yarn test`) still uses the shared dev branch `br-twilight-feather-bd4o3pqa`, which steps 5 to 10 all use for tests; that's where new migrations are tried first. A later step's migrations go to its own production branch, so this step's live server isn't affected while it is graded.

## Choices I made

- **`pg` (node-postgres 8.23.1), not Neon's HTTP driver.** Hyperdrive speaks the Postgres wire protocol, and `forTenant` needs a real transaction on one connection (`BEGIN`, `set_config`, queries, `COMMIT`). Node.js compatibility is on by default for this `compatibility_date`, so `pg` works in the Worker with no flag.
- **The client is closed without waiting.** In workerd, `client.end()` can wait on a socket-close event that arrives late, and the closed socket then raises an error. By then the transaction has already committed or rolled back. So `end()` isn't awaited, and errors after it are ignored. Other connection errors are logged.
- **Order references are random, not sequential.** That avoids a read-then-write race between two concurrent `create_order` calls.
- **Secrets are declared in code.** `src/secrets.d.ts` declares `BETTER_AUTH_SECRET`, so `yarn typecheck` works without a `.env`.

## Run, test and deploy (with yarn)

```bash
cd step-06-neon-production
yarn install
cp .env.example .env               # secret + owner strings for step-06-dev and step-06
yarn db:migrate                    # 001–006 on the dev branch
yarn db:app-role                   # stockroom_app can log in; writes its string to .env
yarn db:migrate:local              # auth tables in the local D1
yarn typecheck
yarn test                          # 107 tests, ~5 minutes (fresh Neon connections locally)
yarn dev                           # http://localhost:8787

# production, once:
yarn db:migrate:production
yarn db:app-role:production        # writes APP_DATABASE_URL_PRODUCTION to .env
npx wrangler hyperdrive create learn-mcp-step-06 --caching-disabled --connection-string "<APP_DATABASE_URL_PRODUCTION from .env>"
#   then put the printed id in wrangler.jsonc (hyperdrive[0].id)
yarn db:migrate:remote             # auth tables in the remote D1
npx wrangler secret put BETTER_AUTH_SECRET
yarn deploy
yarn db:seed:production --email you@example.com   # after connecting once from Claude
```

**To confirm requests go through Hyperdrive:** in the Cloudflare dashboard, open **Storage & databases → Hyperdrive → learn-mcp-step-06 → Metrics**. Each tool call shows up as queries there, and the cache hit ratio stays at zero because caching is off. The time per tool call should drop from seconds (local, direct) to a fraction of a second.

## Try it in Claude and ChatGPT

1. "Show me our latest orders." Then: "Next page."
2. "Show me Karachi Foods' orders since September."
3. "Summarise our sales by month, then by customer."
4. "Record an order for Karachi Foods (buying@karachifoods.pk): 5 bags of Basmati Rice 5kg and 12 Green Tea 100g." Claude should confirm first.
5. "Now show my latest orders": the new order is first, at today's prices.

Screenshots: `claude.png` and `chatgpt.png` in this folder, showing paging through orders and creating an order.
