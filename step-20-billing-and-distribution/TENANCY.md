# TENANCY.md: how Stockroom keeps its customers' data apart

**Status:** decided, step 07. **Applies to:** every tool, resource, cache key, log line and background job from here on.

Stockroom sells one sales assistant to many distributors and retailers. Each customer company is a **tenant**. One server serves them all, so the most important property of the system is that no company can ever see or change another's data. This record compares the three ways to isolate tenants, says which we chose and why, lists every place the server touches company data, and records the proof.

## The three isolation models

| | **Pool**: shared tables + row-level security | **Bridge**: a schema per tenant | **Silo**: a database (or Neon project) per tenant |
| --- | --- | --- | --- |
| **How it works** | One set of tables; every row carries `org_id`; Postgres policies filter each transaction to one company | One database; each company gets its own schema (`tenant_42.orders`); the connection sets `search_path` | Each company gets its own database, or its own Neon project |
| **Isolation** | Logical. Strong if *every* table has a forced policy and the company is set for every transaction; one missing policy is a leak. We test this exhaustively (the data matrix) | Logical. A query with the wrong `search_path`, or a fully qualified name, crosses tenants; schemas don't stop a role from reading another schema unless grants are per schema | Physical. A connection to A's database can't name B's rows at all. The strongest; the easiest to explain to an auditor |
| **Cost** | Lowest: one database, one Hyperdrive config, one compute that scales to zero | Low, but every schema adds catalog bloat; Postgres slows with tens of thousands of schemas | Highest per tenant: a database each, a Hyperdrive config each; a Neon project each costs a compute each |
| **Migrations** | Run once | Run once *per schema*; a failure halfway leaves tenants on different versions | Run once *per database*; needs a runner that walks every database (`yarn db:migrate:all`) and stops if one is missed |
| **Noisy neighbours** | One heavy company slows the shared compute for everyone; handled with per-company limits (step 20) | Same as pool: one compute | None between tenants: each has its own compute (with a Neon project per tenant) or at least its own database |
| **Backups and restore** | One backup; restoring *one* company means extracting its rows | Per-schema dump/restore is possible | Per-tenant point-in-time restore and branching come for free with Neon; "delete everything about company X" is dropping one database |
| **Compliance** | Hard to promise "your data is never in the same database as anyone else's" | Same as pool | Easy: data residency (a Neon project in the customer's region), separate encryption, separate retention, customer-managed deletion |
| **Onboarding a tenant** | Free: a new `org_id` | `CREATE SCHEMA` + migrations | Create database + migrations + a Hyperdrive config + a deploy (binding) |

(The Neon multi-tenancy guide makes the same split: a database per tenant is natural on Neon because databases and branches are cheap, but the shared-table pattern is the cheapest way to serve many small tenants.)

## Decision

**Shared tables with row-level security (pool) for most companies, and a dedicated Neon database (silo) for an "enterprise" tier.** No bridge.

- **Why pool by default.** Stockroom's customers are small distributors: many of them, each with modest data. A shared database costs one compute for all of them, migrations run once, and a new company needs no setup at all (no row in `tenants` means shared). The risk, one missing filter, is covered three times: every query says `WHERE org_id = $1`; forced RLS policies filter again in Postgres itself; and the data matrix (step 6) proves each layer on its own.
- **Why a silo tier.** Some customers (a large distributor, a regulated one) will ask for their data in a database of its own, their own backups, deletion on demand, or a region. That is a sales conversation we want to be able to say yes to without forking the code. The enterprise tier gets its own Neon database behind its own Hyperdrive config.
- **Why not bridge.** It has the migration fan-out of the silo with the shared-compute risks of the pool, and Postgres catalog bloat on top. It buys nothing the other two don't.
- **One code path for both.** The **tenant router** (`src/tenant/router.ts`) is the only code that knows the tier. Tools receive a `TenantDatabase` and call `run()`; the same migrations run on every database; and the dedicated database still has the same forced RLS policies, so even there every query says which company it is for. A bug in tool code behaves the same on both tiers, and is caught by the same tests.
- **In this build** the dedicated database is a second database (`stockroom_enterprise_1`) on the same Neon branch. In production, for a customer who needs physical separation of compute or a region, the same binding would point at a separate Neon project. Nothing in the code changes.

## The tenant context, once per request

`src/tenant/resolve.ts` builds a `TenantContext` once per MCP request, after the token's signature, issuer, audience and expiry are verified:

| Field | Source | Why there |
| --- | --- | --- |
| `orgId` | The token's `org_id` claim | Chosen by the user when they connected (the "Choose a company" page). A token speaks for one company for its whole life; there is no switch-company tool |
| `userId` | The token's `sub` | |
| `role` | The `member` table in D1, **read on every request** | So a demotion applies on the next call, not when the token expires |
| (membership) | The same lookup: no row means **403** | So a removed member is refused on the next call. Lesson 18.14's gap (a removed person's token works until it expires) is closed |
| `tier`, `database` | The `tenants` directory in the shared database, cached in KV under `org:<orgId>:placement` for 60 s | Where the company's data lives. Unknown binding or failed lookup: **503**, never a fall-back to the shared database |
| `requestId` | `crypto.randomUUID()` | For logs, and for the envelope background work carries |

Membership decides **which** company's data a call may touch; the role decides **what** it may do there. No tool, resource or prompt takes a company or user ID as input; arguments named `org_id` are simply not in any schema and are ignored.

Helpers in `src/tenant/context.ts`, for every later step:

- `tenantKey(ctx, ...parts)`: `org:<orgId>:<part>:…` for KV, caches and log fields. Each part must match `[A-Za-z0-9_.-]{1,64}`, so a value can't contain `:` and climb into another company's keys.
- `tenantObjectName(ctx)`: `org:<orgId>:user:<userId>`, the name of a per-user Durable Object (step 11); `companyObjectName(ctx)`: `org:<orgId>` for company-wide state.
- `TenantEnvelope` `{ orgId, userId, requestId }`, made by `envelopeFor(ctx)` and checked by `isTenantEnvelope`, for queue messages (12), Workflow params (13), tasks (14) and events (15). The handler re-checks membership before acting.

## Every place the server touches company data

| Where | What | How it gets the tenant |
| --- | --- | --- |
| Tools: `describe_schema`, `answer_business_question`, `compare_designs`, `list_orders`, `get_order`, `get_sales_summary`, `create_order` | Neon (shared or dedicated) | `ctx` → router → `forTenant` (company set per transaction, RLS) + `WHERE org_id = $1` in the SQL |
| Tools: `search_sales_policy`, `find_products`, `list_policy_documents`, `add_policy_document` (step 8) | Neon `policy_documents`, `policy_passages`, `products` embeddings (forced RLS, `vector(1024)`) | Router → `forTenant` + `WHERE p.org_id = $1`; the question is embedded **before** the transaction, and only passages embedded by the same model are compared. `add_policy_document` is admin-only and replaces a document in one transaction |
| Widgets (step 9): `ui://stockroom/orders-table-v1.html`, `sales-chart-v1.html`, `order-form-v1.html` | Nothing: the HTML is identical for every company and holds no data | Data reaches a widget only as a tool result for the caller. Every call a widget makes (`list_orders`, `get_order`, `get_sales_summary`, `create_order`) goes back through the host as an ordinary `tools/call` with the user's token, so the server resolves the company again. The widget never sees a token, a company ID or our URL |
| Skills (step 10): `skills/list`, `skills/get`, `resources/read` of `skill://stockroom/...` | The shared `monthly-sales-review` (no company data) and the caller's own `company-playbook`, rendered from Neon `company_playbooks` (forced RLS) | A skill catalog is built per request from the tenant context; the playbook is read through the router → `forTenant` + `WHERE org_id = $1`. Every result is `cacheScope: "private"` (the same URI is different content per company). No URI, cursor or argument names a company |
| Tools: `get_company_playbook`, `update_company_playbook` (admin) (step 10) | Neon `company_playbooks` | Router → `forTenant`; the admin check uses `ctx.role`, read fresh each request |
| Database connections (step 11) | Neon, directly (no Hyperdrive: see NOTES.md) | The router maps the context's database name to a secret (`APP_DATABASE_URL`, `APP_DATABASE_URL_ENTERPRISE_1`), as `stockroom_app` through Neon's pooler; an unknown name fails closed |
| MCP Events (step 15): `events/poll`, `events/subscribe`, `events/unsubscribe`, `list_recent_events` | Neon `events` (the company's log, numbered **per company**), `event_subscribers` (forced RLS); webhook subscriptions in each user's `UserState` | Poll reads only the caller's company's log, so cursors never cross companies (each company's numbering starts at 1). Webhook subscriptions are keyed by `(company + user, url, name, arguments)` and stored in that user's own object. Fan-out reads only that company's subscribers. Every queue message carries the tenant envelope, and each delivery re-checks the subscriber is still a member (else a signed `terminated` envelope) |
| MCP Tasks (step 14): `tasks/get`, `tasks/update`, `tasks/cancel` | Neon `sales_reports`, then the Workflow binding | A task ID is a report's run ID (128 random bits), always looked up in the **caller's company's** table first; any other ID, including another company's, is `-32602` "Task not found" (identical to one that doesn't exist). There is no `tasks/list`. `tasks/update` answers only from the user who started the task; `tasks/cancel` only from that user or an admin |
| Workflow runs (step 13): `learn-mcp-step-13-sales-report` | Neon `sales_reports` + orders (forced RLS) | Params are the tenant envelope. The first step re-reads the run **as that company** and stops for good (NonRetryableError) unless it was started by that user; every step queries through the router. Publishing re-checks in D1 that the approver is still an admin and the starter still a member |
| Tools: `start_sales_report`, `get_report_status`, `approve_report` (admin) (step 13) | Neon `sales_reports`, then the Workflow binding | The company's own table is consulted **first**; a run ID is only passed to the Workflow binding after that table vouches for it, so another company's ID is "not found" before any instance is touched |
| Queue messages (step 12): `learn-mcp-step-12-order-imports` and its dead-letter queue | Neon `imports`, `import_rows`, `orders` (forced RLS) | Every message carries the tenant envelope (`orgId`, `userId`, `requestId`). The consumer re-reads the import **as that company** (it must exist there and be started by that user), re-checks membership and role in D1 right before writing (removed or demoted → import refused with a reason), then writes through the router → `forTenant` |
| Tools: `bulk_import_orders` (admin), `get_import_status` (own imports only) (step 12) | Neon `imports`, `import_rows` | Router → `forTenant` + `WHERE org_id = $1` (+ `started_by = $2` for status) |
| Durable Object `UserState` (step 11): draft order + rate-limit counter | The object's own SQLite storage | Named `org:<orgId>:user:<userId>` by `tenantObjectName` from the verified context (`userStateFor` in `src/state/access.ts`); no tool takes a name, ID or object key. The same person in two companies has two objects |
| Tools: `add_to_draft`, `view_draft`, `clear_draft`, `submit_draft` (step 11) | `UserState` + Neon `customers`/`products`/`orders` | Names checked against the company's catalog through the router (RLS); `submit_draft` writes through `createOrder` inside `forTenant` |
| Rate limit on every non-read-only tool (step 11) | `UserState` | Counted in the caller's own object, so one user's calls never use up another user's (or company's) allowance |
| Tool: `open_order_form` (step 9) | Neon `customers`, `products` | Router → `forTenant` + `WHERE org_id = $1`; a customer email or product the model passes is kept only if it is the company's own |
| Workers AI (`AI` binding, bge-m3) | The question's text, or an admin's document | Sends text only, never a company ID; nothing is stored there. Results come back to the same request |
| Resource `order://{order_ref}` (list and read) | Neon | Same router; "not found" is identical for missing and foreign orders |
| Tools: `get_company_settings`, `update_company_settings` | Neon `company_settings` (RLS) + KV cache | Router for the row; KV key `tenantKey(ctx, "settings")`; the update deletes the key |
| Tools: `get_current_user`, `list_my_companies`, `list_company_members`, `invite_member`, `remove_member` | D1 (Better Auth's `member`, `organization`, `invitation`) | `ctx.orgId` / `ctx.userId` in every query; admin tools check `ctx.role` |
| The tenant directory | Neon `tenants` in the shared database (RLS: a company reads only its own row) | Looked up through the router as that company |
| The router's cache | KV `org:<orgId>:placement` | `tenantKey` |
| Logs | JSON lines through `logLine` (step 16) | Tool name, outcome and error message only; no rows, no SQL values; `redact()` strips connection-string passwords, tokens and webhook secrets |
| Tool `delete_order` (admin) (step 16) | Neon `orders`, `order_items` (forced RLS; `stockroom_app` may DELETE these two tables only) | Router → `forTenant` + `WHERE org_id = $1`; another company's reference is "No order" both when asking and when confirming |
| Confirmations of destructive tools (step 16) | The sealed `requestState` / `confirmation_token`; spent nonces in the user's `UserState` | Bound with HMAC to `orgId` + `userId` from the verified context, plus the tool and an argument hash: a confirmation replayed by a user of another company is refused (`-32602`, or "issued to another user or company") |
| Audit log, `list_audit_log` (admin) (step 16) | Neon `audit_log` (forced RLS; insert and read only) | Written after each tool call through the router → `forTenant` with the caller's `orgId`; read the same way, so an admin sees only their own company's entries |
| Request limit (step 16) | Workers rate-limit binding `MCP_RATE_LIMIT` | Keyed `org:<orgId>:user:<userId>` (`tenantObjectName`), so one user's traffic never uses another's allowance |
| Logs, one line per tool call (step 17) | Workers Logs | `orgId`, `userId` and `requestId` from the verified context, the tool, timing, outcome and `errorType`; never arguments, results or names. Anyone with dashboard access sees every company's lines: it's the operator's view, not a customer's |
| Trace spans (step 17) | Workers traces | `org.id` on the tool, Postgres and queue spans, from the verified context; the database binding, never SQL values |
| Evals (step 17) | The deployed server, through the Claude API's MCP connector | One eval account, signed in with `stockroom:read` only: it reads one company's data and can change nothing |
| CI (step 17) | A throwaway Postgres in the GitHub job | The cross-tenant suite (`tests/tenancy`) and every isolation test run on every push, against Neon-like roles: an owner with BYPASSRLS but no superuser, `stockroom_app` under forced RLS |
| Environments (step 18) | Staging: step 12's D1, the Neon `step-18-staging` branch (from the empty `main`), its own KV, queues, Workflow and rate-limit namespace; production: step 13's D1 and the `step-18` branch | No user, company, row, cache entry, queue message, Workflow run or secret is shared between staging and production. Staging was migrated from scratch and seeded with demo companies only |
| Live isolation gate (step 18) | `yarn check:live` against staging before every production release, and against production pinned to the new version during the canary | Two new users, two companies: B never sees A's playbook, audit entries or report (the same answer as a made-up ID), as a tool or as a task |
| Tool `show_dashboard` (step 19) | Neon (every sales panel, imports, reports), the user's `UserState` Durable Object (the draft) | One read-only transaction through the router (`forTenant`, RLS, `WHERE org_id = $1`); the draft object is named from the verified company and user; imports filtered to the caller (`started_by`), reports to the company. No company or user in the input: an extra field is ignored or refused. Proven in `test/dashboard.test.ts` (company B: zeros and empty panels; a colleague: the company's numbers but not your draft) |
| The dashboard widget (step 19) | `ui://stockroom/dashboard-v1.html` | Holds no data; its period buttons call `show_dashboard` through the host with the user's own token |
| Plans and billing (step 20) | Neon `company_plans`, `checkout_sessions`, `stripe_events` in the SHARED database (forced RLS); `plans` is a shared price list (read-only) | Read and written through the router as the caller's company. Upgrades only by an admin of that company, recorded against it |
| Stripe webhook (step 20) | `POST /billing/stripe/webhook` | No signed-in company: it finds one ONLY through `billing_company_for_session` / `billing_company_for_subscription` (SECURITY DEFINER, return one org_id for an ID the server recorded), then writes as that company under RLS. Metadata or `client_reference_id` naming another company is ignored: tested |
| Usage limits (step 20) | `CompanyUsage` Durable Object, one per company (`org:<orgId>`, `companyObjectName`) | Named from the verified company; one company's usage never counts against another's; 20 concurrent calls can't pass the limit. Plan cached in KV under `org:<orgId>:plan` |
| Background work and plans (step 20) | `imports.plan_at_start`, `sales_reports.plan_at_start` | The consumer and the Workflow re-read the company's plan from Neon at run time; a cancellation or downgrade stops the work with the reason |
| Prompts | None any more (the step 3 notes prompt went with the notes in step 5) | n/a |
| Pages (`/sign-in`, `/select-company`, `/consent`, `/settings/sso`, `/accept-invite`) | Better Auth's session | Better Auth checks membership (for example, `set-active` to a company you're not in is refused) |

## Per-company single sign-on (optional part)

Built in step 4 and unchanged: an admin registers the company's OIDC provider on `/settings/sso` with `organizationId` set to their company, and Better Auth's SSO plugin provisions staff who sign in through it into **that** organization as `member`. What step 7 adds is that this is now one of several ways a person lands in a company (invitation, SSO, an admin adding them); all of them end in a `member` row, and that row is what the tenant context reads on every request. Someone in two companies (say through SSO in one and an invitation to another) picks one on the "Choose a company" page each time they connect; each connection, and each token, speaks for that one company only. Domain verification stays on, so an unverified provider can't capture another company's email domain.

## Test results: the cross-tenant suite (`tests/tenancy/`)

Company **A** is on the shared tier, company **B** on the enterprise tier in its own database (`stockroom_enterprise_1`); B also has an order (`MARKER-B-1`) only it has. Run with `yarn test` (or `yarn vitest run tests/tenancy`).

| Attempt (as A, against B unless noted) | Result |
| --- | --- |
| Tier resolution: A is `shared`, B is `enterprise` | ✅ passes |
| B's rows are in B's database only (241 orders there, 0 in the shared one), and none of A's are there | ✅ passes |
| `get_order` with B's order reference | ✅ refused: "not found", **word-for-word the same** as a reference that doesn't exist |
| Same reference (`SO-1001`) in both companies | ✅ each company gets its own order |
| `resources/read order://MARKER-B-1` | ✅ refused, nothing of the order in the error; B reads it fine |
| KV: B changes its settings to USD | ✅ A still reads PKR; B's cached copy is under `org:<B>:settings` |
| A query with its `WHERE` clause removed, through the router (shared and dedicated) | ✅ RLS still returns only the caller's rows |
| `org_id` / `orgId` smuggled into tool arguments | ✅ ignored |
| Switching to a company A isn't in (`set-active`, then reconnecting) | ✅ refused; no token for B is issued |
| A token edited to say `org_id = B` | ✅ 401 (signature fails) |
| A removed member of the **dedicated** company, same token | ✅ 403 on the next call |
| A demoted admin calling `update_company_settings`, same token | ✅ "Forbidden (403)" |
| A member calling every admin tool | ✅ "Forbidden (403)" for each; reading still works |
| An admin removing themselves | ✅ refused |
| An invitation accepted by someone signed in with a different email | ✅ refused; the invited email can accept, and becomes a `member` |
| Accepting or viewing an invitation with only its ID (members can see IDs), with a wrong token, or after signing up as the invited address without the link | ✅ 403: the link carries a secret token (only its SHA-256 hash is stored, in D1) and every invitation endpoint requires it; listing invitations is refused too |
| `tenantKey`, `tenantObjectName`, `TenantEnvelope`, `isTenantContext` with hostile values | ✅ refused (unit tests) |
| **Step 8, search by meaning** (`tests/tenancy/search-isolation.test.ts`): C (shared, same table as A) and B (dedicated) each hold the nearest possible passage for A's question | ✅ C and B get their own passage first; A **abstains**, and neither marker appears in A's response |
| A product only C has, searched by A by meaning and by its exact stock code | ✅ never returned |
| A `SELECT` on `policy_passages` with no `WHERE`, as A under RLS | ✅ only A's rows |
| A inserting a `policy_documents` row for C | ✅ refused (`WITH CHECK`) |
| A replacing its own `pricing` document while C has one with the same ID | ✅ C's is untouched |
| **Step 9, widgets** (`test/widgets.test.ts`): the order-form widget's HTML for A and for B | ✅ byte-for-byte the same, with none of B's data in it |
| A's `open_order_form` prefilled with B's customer email | ✅ not chosen ("isn't a customer"), and B's customer name appears nowhere in the result |
| The `create_order` call the form makes, with A's token and B's customer | ✅ "No customer with the email…", nothing saved |
| **Step 10, skills** (`test/skills.test.ts`, `tests/tenancy/cross-tenant.test.ts`): B's playbook (shared tier, and the dedicated-tier company) through A's `skills/list`, `skills/get`, `resources/read` and `get_company_playbook` | ✅ B's marker never appears; A gets its own ("hasn't set a playbook yet") |
| The same playbook URI for two companies | ✅ different digests, both `cacheScope: "private"` |
| A member calling `update_company_playbook` | ✅ "Forbidden (403)", nothing changed |
| **Step 11, Durable Objects** (`test/drafts.test.ts`): the same user ID connected to company A, then to company B | ✅ two objects: B's draft is empty while A's holds 7 bags of rice |
| `view_draft` with `org_id` / `user_id` smuggled into the arguments | ✅ ignored; the object comes from the token |
| User X hitting the rate limit | ✅ X is refused, X's reads still work, and another user's writes are unaffected |
| **Step 12, queues** (`test/imports.test.ts`): a message whose envelope says company A but names company B's import, and one that says B but names A's user | ✅ acknowledged and logged; no order written in either company |
| An import whose starter was demoted, or removed, after queuing | ✅ refused at run time with the reason; nothing written |
| Another user's `get_import_status` | ✅ "You haven't started any imports" |
| **Step 13, Workflows** (`test/reports.test.ts`): `get_report_status` and `approve_report` by another company with a real run ID | ✅ "No report …" (the Workflow is never asked) |
| A run whose envelope names another company's admin for company A's report | ✅ the first step stops it (errored); the report row is untouched |
| An approval from a member, or after the starter left the company | ✅ refused at publish time, with the reason |
| **Step 14, Tasks** (`test/tasks.test.ts`): another company's task ID through `tasks/get`, `tasks/update`, `tasks/cancel` | ✅ `-32602` "Task not found", word for word the same as a made-up ID; the task is unchanged |
| A colleague answering the starter's size question; a member cancelling someone else's task | ✅ refused; the task is unchanged |
| **Step 15, Events** (`test/events.test.ts`): company B polling from its own start (`e1.0`) after A's orders | ✅ no events; `list_recent_events` for B: "no events yet" |
| A's order with webhook subscribers in A and B | ✅ only A's URL receives it, signed with A's secret; B's receives nothing |
| A subscriber removed from the company, then an event | ✅ a signed `terminated` envelope, the subscription removed, no event delivered |
| The starter removed while the task waited for their answer | ✅ their `tasks/update` is refused (not a member), and an answer that reached the Workflow is re-checked there: cancelled with the reason |

**25 of 25 pass**, and the whole step's suite (sign-in, sales, orders, the step 6 data matrix and this one) is **138 of 138**.
