# Step 05 notes: Relational databases and normal forms with Neon

**Live MCP URL:** https://learn-mcp-step-05.mujtabamcp.workers.dev/mcp (deployed 3 December 2026)

## What I built

The step 4 server (Better Auth sign-in, companies and roles, all unchanged) with a real business database. The KV notes are gone. Each company's sales now live in **Neon Postgres**, in a schema I took from a messy spreadsheet to third normal form, and three read-only tools answer questions from it.

| Piece | Where | What it does |
| --- | --- | --- |
| Migrations | [db/migrations/](db/migrations/) | `001` loads the flat spreadsheet; `002`, `003` and `004` take it to 1NF, 2NF and 3NF |
| Migration runner | [scripts/migrate.ts](scripts/migrate.ts) | Applies each file once, in order, in a transaction, and records it in `schema_migrations` |
| Database client | [src/db/client.ts](src/db/client.ts) | Neon's HTTP driver: one HTTPS request per query, nothing held open between requests |
| Business questions | [src/sales/questions.ts](src/sales/questions.ts) | Ten fixed, parameterized queries, always filtered to the caller's company |
| Tools | [src/tools/sales.ts](src/tools/sales.ts) | `describe_schema`, `answer_business_question`, `compare_designs` (all read-only) |
| Demo data | [scripts/generate-flat-sales.ts](scripts/generate-flat-sales.ts), [scripts/seed-company.ts](scripts/seed-company.ts) | A year of sales for the demo company, copied into your own company by `yarn db:seed` |

The auth data stays in D1. Step 05 has its **own** D1 database, `learn-mcp-step-05-auth`, so nothing here can disturb step 04 while it is graded. (The two Workers also have different `BETTER_AUTH_SECRET`s, which encrypt the signing keys stored in D1, so they couldn't share one anyway.) D1's migrations are in `migrations/`; Neon's are in `db/migrations/`.

## Neon branches

| Branch | Used by |
| --- | --- |
| `step-05` | The deployed Worker (`DATABASE_URL` secret) and `yarn db:migrate:production` |
| `step-05-dev`, made from `step-05` | `yarn dev`, `yarn test`, `yarn db:migrate`, experiments |

Production uses the Neon branch `step-05` (`br-little-fog-bdjjrrvv`, endpoint `ep-jolly-unit-bdvntd1s`), made from the dev branch on 3 December 2026; step 6 has its own `step-06` branch made from it, so a later migration can't break this step while it is graded. `yarn db:migrate:production` refuses to run if both connection strings point at the same branch.

## Tables, rows and keys, using what we created

- A **table** holds one kind of thing: `customers` holds customers. A **row** is one of them: Karachi Foods. A **column** is one fact about every row: its `city`.
- A **primary key** names exactly one row. In `orders` it is `(org_id, order_id)`: the company plus the order's number in that company.
- A **foreign key** points at a row in another table. `orders (org_id, customer_id)` points at `customers (org_id, customer_id)`, so every order belongs to a real customer *of the same company*.
- **One-to-many:** one customer has many orders; one order has many order items.
- **Many-to-many:** orders and products. One order has many products and one product is in many orders. `order_items` is the table in between, one row per (order, product line).

## The flat spreadsheet and its anomalies

[`001_staging_flat_sales.sql`](db/migrations/001_staging_flat_sales.sql) loads `staging.flat_sales`: 571 rows for 240 orders from Dec 2025 to Nov 2026. Every column is `text`, as in a spreadsheet export, and every row repeats the customer's name, email and city and the product's name, category and price.

What the data really shows (dev branch, demo company):

| Anomaly | What I saw | Query |
| --- | --- | --- |
| **Update anomaly**: one fact, many copies, and they disagree | Karachi Foods has **two cities**: 10 rows say Karachi, 18 say Hyderabad. Lahore Mart's email is typed two ways (14 × `orders@lahoremart.pk`, 6 × `Orders@LahoreMart.pk`). Green Tea is filed under **Beverages** (14 rows) and **Tea** (7). Basmati Rice has **two prices** (2450.00 and 2646.00). | `SELECT customer_city, count(*) FROM staging.flat_sales WHERE customer_name = 'Karachi Foods' GROUP BY 1;` |
| **Insert anomaly**: you can't record a fact until another fact exists | A new product (say *Honey 500g, Pantry, 950.00*) can't be added to the catalog until someone buys it: a row needs an order reference, a date and a customer. The same goes for a new customer who hasn't ordered yet. | `INSERT INTO staging.flat_sales (org_id, product_name, category, unit_price) VALUES ('demo', 'Honey 500g', 'Pantry', '950.00');` creates a "sale" with no order, no customer and no quantity |
| **Delete anomaly**: deleting one fact deletes another | Deleting a customer's orders deletes the only record of that customer's email and city. Deleting the one order that has a product removes the product, its category and its price from the business entirely. | `DELETE FROM staging.flat_sales WHERE order_ref = 'SO-1096';` |
| **Not even 1NF** | 11 rows put several products in one cell (`Basmati Rice 5kg; Cheddar Cheese 400g; Bath Soap 4pk`, quantities `11; 3; 4`). | `SELECT count(*) FROM staging.flat_sales WHERE product_name LIKE '%;%';` returns 11 |

The last one costs real money. Summing `unit_price × quantity` over the spreadsheet gives **3,822,014.00**, but the true total is **4,033,353.00**, because rows with lists in their cells can't be multiplied and drop out silently. `compare_designs` with `total_revenue` shows this live.

## From the spreadsheet to 3NF, one form at a time

### First normal form (1NF): one value per cell, no repeating groups
- **The rule.** Every cell holds a single value of one type, and the table has a key.
- **What breaks it.** `product_name`, `category`, `unit_price` and `quantity` sometimes hold a list. Every column is text, so `'2; 5'` is a legal quantity.
- **The fix.** [`002_first_normal_form.sql`](db/migrations/002_first_normal_form.sql) creates `staging.sales_1nf`. It splits each list into one row per product (`unnest` over the four arrays side by side), gives each column a real type (`date`, `numeric(10,2)`, `integer`) with `CHECK`s, and keys each line by `(org_id, order_ref, line_no)`. 571 rows become **590 lines**.

### Second normal form (2NF): every column depends on the whole key
- **The rule.** In a table with a composite key, no column may depend on only part of it.
- **What breaks it.** In `sales_1nf` the key is `(org_id, order_ref, line_no)`, but `order_date`, `customer_name`, `customer_email` and `customer_city` depend only on `order_ref`. A 4-line order stores its date and customer four times, and the lines could disagree about who bought it.
- **The fix.** [`003_second_normal_form.sql`](db/migrations/003_second_normal_form.sql) moves the order facts into `staging.orders_2nf`, keyed `(org_id, order_ref)`: 240 orders. The line facts (product, category, price, quantity) go to `staging.order_lines_2nf`, keyed `(org_id, order_ref, line_no)`, with a foreign key to its order.

### Third normal form (3NF): no column depends on another non-key column
- **The rule.** Every non-key column is a fact about the key, the whole key, and nothing but the key.
- **What breaks it.**
  - In `orders_2nf`, `customer_name` and `customer_city` depend on `customer_email`, a non-key column. That is a transitive dependency: order → customer → city. It is why Karachi Foods has two cities.
  - In `order_lines_2nf`, `category` depends on `product_name`, which is why Green Tea is in two categories.
- **The fix.** [`004_third_normal_form.sql`](db/migrations/004_third_normal_form.sql) creates one table per thing: `categories`, `products`, `customers`, `orders`, `order_items`. Moving the data forced the decisions the spreadsheet never made:
  - **A customer is one email address, in any case.** Lahore Mart is one customer, and emails are stored lower-case (a `CHECK` enforces it). Their name and city come from their **most recent** order, so Karachi Foods is in Karachi.
  - **A product's category is the one most of its lines use.** Green Tea goes in Beverages, and "Tea" disappears.
  - **A product's catalog price is its price on its most recent sale.** Basmati Rice is 2646.00.

  Result: 6 categories, 20 products, 18 customers, 240 orders, 590 order items.

### The copy we keep on purpose
`order_items.unit_price` repeats a price that `products.list_price` also holds, which looks like a 3NF violation. It isn't the same fact, though. `list_price` is what the product costs **today**. `unit_price` is what this customer paid **on the day of the sale**. Prices rose 8% on 1 July. If old orders looked their price up in the catalog, every order before July would now show the wrong amount, and last year's revenue would change whenever the catalog does. `compare_designs` with `product_prices` shows both side by side.

### The company is in every key
Every table has `org_id`, the company from step 4's token. Every primary key starts with it, and every foreign key includes it, for example `FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)`. So a row can never point at another company's row, even through a bug in my code. A test tries exactly that and gets a foreign-key error. Step 6 adds row-level security on top.

## ER diagram

```mermaid
erDiagram
    categories ||--o{ products : "groups"
    customers ||--o{ orders : "places"
    orders ||--|{ order_items : "has lines"
    products ||--o{ order_items : "sold as"

    categories {
        text org_id PK
        bigint category_id PK
        text name "UNIQUE (org_id, name)"
    }
    products {
        text org_id PK, FK
        bigint product_id PK
        bigint category_id FK
        text name "UNIQUE (org_id, name)"
        numeric list_price "today's price, >= 0"
    }
    customers {
        text org_id PK
        bigint customer_id PK
        text name
        text email "lower-case, UNIQUE (org_id, email)"
        text city
    }
    orders {
        text org_id PK, FK
        bigint order_id PK
        text order_ref "UNIQUE (org_id, order_ref)"
        bigint customer_id FK
        date order_date
    }
    order_items {
        text org_id PK, FK
        bigint order_id PK, FK
        int line_no PK "> 0"
        bigint product_id FK
        int quantity "> 0"
        numeric unit_price "price paid on the day, >= 0"
    }
```

## The tools

| Tool | What it does | Safety |
| --- | --- | --- |
| `describe_schema` | The five tables, their columns, keys and constraints (read from Postgres's own catalog, so they can't drift), and the row counts for your company | Fixed SQL; counts filtered by your company |
| `answer_business_question` | One of ten named questions: `monthly_revenue`, `top_products`, `best_customers`, `revenue_by_category`, `revenue_by_city`, `average_order_value`, `repeat_customers`, `slow_movers`, `largest_orders`, `lapsed_customers`. Optional `from`/`to` dates and a `limit` (1–50) | The question is an enum. Each is a fixed, parameterized query with `$1` = your company. The model never writes SQL |
| `compare_designs` | `customer_cities`, `product_categories`, `product_prices` or `total_revenue`, asked of the spreadsheet and of the 3NF tables, with the anomaly explained | Fixed SQL, your company only |

All three are marked `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true` and `openWorldHint: false`. If the database fails, the tool returns a short error the model can relay ("try again in a moment"). Postgres's own message goes to the Worker's logs, never to the model, because it can name tables and values. `get_current_user` and `list_company_members` are unchanged from step 4.

## Choices I made

- **The driver: `@neondatabase/serverless` (1.2.2) over HTTP.** A Worker can't keep a database connection open between requests. Neon's HTTP mode sends each query as one HTTPS request, so there is nothing to open, pool or leak. The migration runner, which needs one session for a multi-statement transaction, uses the same package's `Pool` over a WebSocket, which Node 22+ has built in. Step 6 moves the Worker to Hyperdrive, which pools real Postgres connections close to Neon.
- **A migration runner of about 50 lines, in the project.** It runs `db/migrations/NNN_name.sql` in name order. Each file runs in its own transaction together with the row recording it in `schema_migrations`, so a failed file leaves nothing behind. An advisory lock stops two runs at once. My first try of `004` failed halfway (a wrong column name) and rolled back cleanly. I fixed it and ran again.
- **The spreadsheet is generated, then committed.** [scripts/generate-flat-sales.ts](scripts/generate-flat-sales.ts) uses a seeded random generator, so the SQL file is the same every time. The mess in it (a second city, a second email spelling, a second category, a price rise, multi-value cells) is planted on purpose.
- **The staging tables stay.** `staging.flat_sales`, `sales_1nf`, `orders_2nf` and `order_lines_2nf` are kept so the walkthrough can be re-run and `compare_designs` can query the original.
- **Demo data, then a copy for you.** The migrations load the data into a company called `demo`. `yarn db:seed --email you@…` finds the companies where you are an admin (in D1) and copies the demo sales into each one that has none, in one transaction. IDs are kept, which is safe because every key includes `org_id`. No tool can do this: no tool takes a company ID.
- **The seed script and `d1 execute`.** `wrangler d1 execute` has no query parameters, so the email goes into the SQL text. The script accepts only a plain address (letters, digits, `._%+-`, `@`, a domain), so it can't carry a quote. It runs Wrangler with Node directly, without a shell.
- **`.env`, not `.dev.vars`.** Wrangler reads `.env` when there is no `.dev.vars`, so one git-ignored file holds the local secret and both Neon connection strings. `.env.example` has placeholders only.

## Security review

| Area | Status |
| --- | --- |
| SQL injection | Every query is fixed text with `$1…$4` parameters. Questions and comparisons are enums. Dates are validated as `YYYY-MM-DD` and the limit as an integer from 1 to 50, by the schema, before any SQL runs. |
| Tenant isolation | The company comes only from the verified token (`identity.orgId`). Every query filters on `org_id = $1`, and every key includes `org_id`, so cross-company references can't exist. Tests: a company with no data sees nothing from any question or comparison, an `org_id` smuggled into the arguments is ignored, and a cross-company foreign key is refused. |
| Secrets | `DATABASE_URL` is a Wrangler secret in production and lives in git-ignored `.env` locally. No connection string is in any committed file. Scripts print only the Neon endpoint name, never the URL. |
| Database errors | Logged server-side, and a generic recoverable message goes to the model. |
| Least privilege (for step 6) | The Worker still connects as the branch owner role. Step 6 adds a role without `BYPASSRLS` and row-level security. |

## Run, test and deploy (with yarn)

```bash
cd step-05-relational-databases
yarn install
cp .env.example .env               # then fill in the secret and both Neon strings
yarn db:migrate                    # the Neon schema, on the dev branch
yarn db:migrate:local              # the auth tables, in the local D1
yarn typecheck
yarn test                          # 38 tests, inside workerd, against the dev branch
yarn dev                           # http://localhost:8787 (sign up at /sign-in)
yarn db:seed --email you@example.com   # copy the demo sales into your company

# production, once:
npx wrangler d1 create learn-mcp-step-05-auth   # done; its ID is in wrangler.jsonc
yarn db:migrate:remote                          # auth tables in the remote D1
yarn db:migrate:production                      # Neon schema on the step-05 branch
npx wrangler secret put BETTER_AUTH_SECRET      # a new random value
npx wrangler secret put DATABASE_URL            # the step-05 branch's string
yarn deploy
# connect from Claude (it creates your account), then:
yarn db:seed:production --email you@example.com
```

The tests (`yarn test`, 38 of 38 passing) cover:
- The tool list and read-only hints.
- `describe_schema` puts `org_id` first in every primary and foreign key, and counts per company.
- All ten questions answer.
- Monthly revenue adds up to the sum of every order line.
- The limit is honoured, a date range narrows the answer, and a reversed range is refused.
- A made-up question (`SELECT * FROM customers`) is refused.
- Tenant isolation, for every question.
- The foreign-key and `CHECK` constraints.
- Two `compare_designs` anomalies.
- All the step 4 sign-in, token and role tests.

Each test company is deleted afterwards. Only the `demo` company stays on the dev branch.

## Try it in Claude and ChatGPT

After connecting (`/mcp` URL above, sign in, Allow) and running `yarn db:seed:production`:

1. "Explain how my sales data is organised, and why it is split into these tables."
2. "What was our revenue each month this year?"
3. "Who are our five best customers, and which cities are they in?"
4. "Which products are selling slowest since July?"
5. "Why did the old spreadsheet give Karachi Foods two different cities?"

Screenshots: `claude.png` and `chatgpt.png` in this folder, showing the model explaining the schema and answering a business question.
