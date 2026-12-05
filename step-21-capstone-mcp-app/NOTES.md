# Step 21 notes: Stockroom Lettings, the capstone

**Live MCP URL:** https://learn-mcp-step-21.mujtabamcp.workers.dev/mcp

**Staging:** https://learn-mcp-step-21-staging.mujtabamcp.workers.dev/mcp

**Demo video (≤ 3 minutes):** _(link, after recording)_ · **Project defence:** _(link, after recording)_

Stockroom's next product is **Stockroom Lettings**, property management in Claude and ChatGPT for small landlords and letting agencies in Pakistan. Its users are an agency's **manager** (the owner or property manager) and its **office staff**. They ask questions in the chat, and the right screen appears: "who hasn't paid this month?" shows the rent roll, "show me A-103's lease" shows the lease card, "I need to report a repair" shows the ticket form, and "how are we doing?" shows a dashboard built from the question. A month's rent is invoiced in one step. Reminders then follow up on their own and stop as soon as the rent is paid. A bank statement is matched to invoices in the background.

The README allows another client and domain in place of Stockroom Inventory, as long as the requirements table is met. Property management was chosen because it is a market where agencies pay monthly. It also exercises every core row, and it needs the extras for real reasons: invoicing and reminders are real multi-step jobs that wait, and statements are real bulk imports.

## Status (6 December 2026)

| | |
| --- | --- |
| Code | Complete: 32 tools, 5 widgets, 3 migrations, 1 Workflow, 2 queues, 2 Durable Objects |
| Tests | **All pass** (`yarn test`, in Linux like CI): property, billing, security, observability, events, widgets, auth, the data matrix and the cross-tenant suite, including a manager removed or demoted partway through a reminder run or an import |
| Architecture | `yarn check:architecture`: 8 of 8 rules pass (ARCHITECTURE.md), in CI on every push |
| Type check | Clean (Worker, scripts and widgets) |
| Evals | Sets written: 30 tool-choice and 10 dashboard requests. Automated and manual runs happen after deploy (below) |
| Deploy | **Production and staging live.** Their own Neon project (`learn-mcp-capstone`, branches `production`, `staging`, `dev`), with a dedicated database `stockroom_enterprise_1` on each. Queues, Workflow, KV and rate-limit namespaces per environment. Stripe (test mode) prices and webhooks for both |
| Demo agencies | Three on each environment, seeded with the demo portfolio: **Gulberg Lettings** (Agency plan), **Model Town Properties** (Starter, to show limits and the upgrade) and **DHA Estates** (Agency, on the **enterprise tier**: its own database) |
| Live checks (6 Dec) | Production 25/25 and staging 32/32 (sign-in through OAuth, 32 tools and 5 widgets, the read-only sweep, rent roll, lease card, dashboard, ticket form, an urgent ticket, next month's invoicing with 10 reminder runs, a bank import matching 1 and reporting 1, the `ticket.opened` event, plan limits, and isolation: B and C never see A's property, ticket or events). `yarn check:live` release gate: 11/11 on both |

## Architecture

```mermaid
flowchart LR
  subgraph Clients
    C[claude.ai / Claude Desktop]
    G[ChatGPT]
  end
  C & G -- "OAuth 2.1 + Streamable HTTP /mcp" --> W
  subgraph W[Cloudflare Worker: learn-mcp-step-21]
    A[requireMcpAuth<br/>token, audience, scope] --> T[tenant context<br/>org, user, role from D1]
    T --> GU[guard: scope, role, rate limit,<br/>plan limit, audit, logs, spans]
    GU --> TOOLS[32 tools + 5 ui:// widgets<br/>+ events/poll, subscribe]
  end
  TOOLS -- "forTenant: set_config app.tenant_id<br/>+ WHERE org_id" --> N[(Neon Postgres<br/>18 company tables, forced RLS<br/>shared + dedicated DB)]
  TOOLS --> KV[(KV: settings, plan,<br/>placement caches)]
  TOOLS --> US[UserState DO<br/>org:id:user:id<br/>rate limit, webhooks, nonces]
  GU --> CU[CompanyUsage DO<br/>org:id<br/>plan usage]
  TOOLS -- import_bank_statement --> Q1[[Queue: bank-imports + DLQ]]
  Q1 --> CON[consumer: match INV-n / name + exact balance]
  CON --> N
  TOOLS -- issue_rent_invoices --> WF[[Workflow: rent-reminders<br/>sleep until overdue, remind,<br/>waitForEvent payment]]
  WF --> N
  TOOLS -- record_payment --> WF
  WF & TOOLS -- rent.overdue / ticket.opened --> Q2[[Queue: events]]
  Q2 --> EV[record, fan out, signed webhooks]
  EV --> N
  T --> D1[(D1: Better Auth<br/>users, orgs, roles)]
  S[Stripe test mode] -- signed webhook --> W
```

**The data model** (`db/migrations/002_property.sql`, in 3NF). The tables are `properties`, `units`, `renters`, `leases`, `rent_invoices`, `payments`, `maintenance_tickets`, `imports`, `import_rows` and `rent_reminders`. A unit belongs to a property, and a lease joins a unit to a renter. An invoice is one lease's rent for one month, and a payment pays one invoice. Balances are **computed from payments, never stored**, so they can't drift. Three rules are enforced in the database itself, not only in the code:
- one active lease per unit, by a partial unique index;
- one invoice per lease per month;
- one payment per bank reference per company.

**Naming.** In multi-tenancy, a "tenant" is a customer company. In property, a "tenant" is the person renting a flat. To keep them apart, the database calls the people **renters**, and `tenants` stays the platform's directory of companies. The tools and screens say "tenant", because that is what agency staff say.

**What was kept from step 20 and what was removed.** Kept: sign-in and tenancy, the security layer (scopes, typed confirmations, redaction, audit), billing, observability, the widget build and the test harness. Removed: every sales, order, search, skill, task and report tool, with their tables and tests.

## The requirements table

| Requirement | Core or extra | How Stockroom Lettings meets it |
| --- | --- | --- |
| Remote server, good tools | Core | 32 tools with titles, the right hints, tight Zod schemas and recoverable errors ("Unit A-101 exists in Gulberg Heights and DHA Villas: give the property too"). Descriptions are written for the model and tested by the eval set |
| Sign-in, many companies | Core | Better Auth (OAuth 2.1, PKCE, CIMD and DCR) with the organization plugin. Roles: `admin` is the manager, `member` is office staff. Scopes `stockroom:read`, `write` and `admin` |
| Tenant isolation everywhere | Core | Forced RLS on all 18 company tables, `forTenant` per transaction, `WHERE org_id` in every query. Tenant-scoped KV keys and Durable Object names, and a tenant envelope on every queue message, Workflow run and event. Proven by the cross-tenant suite and the data matrix (TENANCY.md) |
| Business data | Core | The 3NF schema above, on Neon |
| Screens in the chat | Core | Rent roll (with month arrows), lease card, ticket form (submits through the host), portfolio dashboard (the model picks from 7 panels) and plan usage |
| Safe against attack | Core | SECURITY.md: a threat model, ten ranked risks, each with its test. Typed confirmations for ending a lease and voiding an invoice. An injection test on tenant-written ticket text |
| Proven and observable | Core | 222 tests, an eval set, one structured log line and span per tool call (OBSERVABILITY.md), CI on every push |
| Production | Core | Staging and production environments, a release checklist with canary and rollback (RELEASE.md), CI (`.github/workflows/step-21-tests.yml`) |
| A price | Core | Below, and in CLIENT.md |

## The extras, and why the client needs them

| Extra | The need | Why something simpler isn't enough | Running cost |
| --- | --- | --- | --- |
| **Multi-step job with waiting (Workflows)** | After invoicing, each unpaid rent must be chased: wait until it's overdue, remind, wait a week, remind again, and stop the moment it's paid. This is the job agencies spend most time on | A cron job would re-scan every invoice every day and keep "who was reminded when" in tables by hand. A Workflow per invoice sleeps for free until it's due, survives deploys, wakes early on a `payment` event, and shows where it is (`get_reminder_status`) | Billed per step and per CPU millisecond: a run is about 10 steps a month. Pennies for a 100-unit agency |
| **Background work (Queues)** | Agencies get paid by bank transfer, and matching a statement of hundreds of lines to invoices is the second biggest chore | Inside one tool call, a long statement would hit time limits and lose work on an error. The queue retries each batch, delivers at least once (the reference rule makes that safe), sends repeated failures to a dead-letter queue, and reports unmatched rows | $0.40 per million operations. A statement is a handful of messages |
| **Telling the client when something happens (Events)** | Agencies want a WhatsApp or SMS when rent goes overdue or an urgent repair is logged. The server sends no messages itself, so the agency's own tools must hear about it | Polling `rent_roll` from outside would need credentials and constant calls. `rent.overdue` and `ticket.opened` go out by poll or a signed webhook, with filters (`min_balance`, `urgent_only`). **Fallback:** clients without Events support use `list_recent_events`, and the rent roll and dashboard show the same facts | One queue message per event, plus one per subscriber |
| **Self-serve plans and billing** | It is a product sold to many agencies, not a bespoke build, so agencies must be able to start free and upgrade on their own | Invoicing each agency by hand doesn't scale past a few. Plans are checked on every call, Stripe Checkout opens outside the chat, and units are capped per plan (the measure agencies think in) | Stripe's fees only. Test mode in the bootcamp |
| **Enterprise tier** | A large agency, or a building owner with a compliance team, may require their tenants' personal data in a database of their own | Shared tables can't promise physical separation. The tenant router gives one company a dedicated database with no change to the tools | One more Neon database, on that customer's bill |
| **Fast, slightly stale data (KV)** | Settings (grace days, reminder rules), the plan and the tenant placement are read on almost every call | Reading them from Postgres each time adds a round trip to every call. They change rarely, and an update clears the cache | Inside the Workers free allowance |
| **Consistent per-user state (Durable Objects)** | Exact per-user write limits, webhook subscriptions with their secrets, spent confirmation nonces, and plan usage counted per company without races | KV is eventually consistent, so 20 parallel calls could pass a limit. A Durable Object counts them one at a time (tested) | Billed per request and per GB-second; idle objects cost nothing |
| **Directory listing** | Agencies should find it in Claude's and ChatGPT's directories | n/a | DISTRIBUTION.md holds the pack |

**Left out, one line each:**
- **Reference data and starter prompts:** the staff ask in their own words; the eval set showed no request that a prompt would serve better than a tool.
- **Company sign-in (SSO):** the code from step 4 is still there and works, but small agencies sign in with email; no client has asked for SSO.
- **Search by meaning:** agencies don't answer questions from documents. Lease terms are structured fields, not prose to search.
- **Know-how (Skills):** the one procedure (month-end rent chasing) is now automated by the Workflow, so there's nothing left to teach the model.
- **Long-running work with a standard face (Tasks):** no single call runs long. Invoicing returns at once, and the reminder runs are tracked per invoice with `get_reminder_status`.

## Evaluation

**Tests: 222 of 222 pass** (Linux, fresh databases, 6 December 2026).

| File | Tests | What it covers |
| --- | --- | --- |
| `test/property.test.ts` | 27 | Portfolio, leases (one active per unit, in code and in the database), rent roll statuses, payments (over-balance, duplicate reference), safe re-invoicing, voiding, the bank-import consumer (match by `INV-n` and by name with the exact balance, duplicates, unmatched, redelivery), the reminder Workflow (every reminder then `finished`, `paid`, wrong user refused, a manager removed or demoted mid-run stops it), the import consumer when its starter is removed or demoted after queuing, tickets (urgent first, the form, resolve needs a note), the dashboard |
| `test/data-matrix.test.ts` | 81 | Every table under RLS; what the app role may not do; every query with RLS bypassed; every read tool never shows company B |
| `tests/tenancy/*` | 25 | The cross-tenant suite (shared and dedicated tiers) and the tenant helpers |
| `test/security.test.ts` | 27 | One block per risk in SECURITY.md |
| `test/billing.test.ts` | 19 | Signatures, admin-only upgrades, a webhook can't be tricked, limits under concurrency, costly-work confirmations, unit caps, a cancellation stops queued work and reminder runs |
| `test/events.test.ts`, `test/widgets.test.ts`, `test/auth.test.ts`, `test/observability.test.ts` | 10, 13, 13, 7 | Events, widgets, sign-in, logs |

**Evals.** `evals/tool-selection.json` has 30 requests from a manager, an owner and office staff, with the expected tool and arguments. `evals/dashboard.json` has 10 requests with the panels the dashboard must choose. `yarn evals` runs them through the Claude API's MCP connector against the deployed server, and `evals/manual-pass.md` is the same list for claude.ai, Claude Desktop and ChatGPT.

**Automated results (6 December 2026, the Claude API's MCP connector, `claude-opus-5-5`, signed in read-only to production as Gulberg Lettings):**

| Set | Result | File |
| --- | --- | --- |
| Tool choice | **29 of 30** (97%) | `evals/results/claude-api.md` |
| Dashboard panels | **10 of 10** | `evals/results/dashboard-claude-api.md` |

The one miss is `ticket-04`, "Ticket 12 is fixed: the plumber replaced the tap washer". The model called `get_ticket` and `list_tickets` to find ticket 12 before updating it. No ticket 12 exists in the demo agency, so it stopped instead of calling `update_ticket`. Checking before writing is the behaviour we want, so neither the tool nor the case was changed after the run. A case naming a real ticket would test the same thing better next time.

**Manual pass** (by hand, in claude.ai, Claude Desktop and ChatGPT): _(to do: `evals/manual-pass.md`)_

## Setup for a new client

1. `yarn install`. Copy `.env.example` to `.env` and fill it in (never commit it).
2. Neon: create the project and branch, then `yarn db:app-role:production` and `yarn db:migrate:all:production`.
3. Cloudflare: the queues (RELEASE.md), the secrets (`wrangler secret put`), then `yarn deploy`.
4. Stripe (test mode): `yarn stripe:setup --webhook https://<worker>/billing/stripe/webhook`.
5. The agency's manager signs up at `/sign-in` and connects the server in Claude or ChatGPT. For a demo, `yarn db:seed:production --email <manager>` loads the demo portfolio.
6. In the chat, the manager sets the rules: "set our grace period to 5 days and remind every 7 days, at most 3 times".

**Run and test locally:** `yarn dev`, then `yarn db:setup:test` (a local Postgres), then `yarn test`.

## Known limits and fallbacks

- **Clients without forms** get the two-call `confirmation_token` fallback for destructive and costly tools.
- **Clients without screens** get complete text from every widget tool. Without the ticket form, the model calls `open_ticket` with the details.
- **Clients without Events** use `list_recent_events`, the rent roll and the dashboard.
- **Payments can't be edited or deleted** in the app; an accountant corrects them.
- **Reminders are records and events, not messages.** The agency connects the `rent.overdue` webhook to its own SMS or WhatsApp sender.
- The dashboard with six panels can pass the 500 px inline height that directory review asks for.

## Demo script (3 minutes)

1. **(0:00)** "I run a small agency in Lahore: two buildings, 12 units." Connected in Claude. Ask **"How are we doing?"** The dashboard shows occupancy, collections against last month, overdue rent and open tickets.
2. **(0:35)** **"Who hasn't paid this month?"** The rent roll appears, overdue first. Click back a month: Sana is two months behind.
3. **(1:00)** **"Show me Sana Tariq's lease."** The lease card shows the balance and open invoices.
4. **(1:20)** Paste three bank statement lines: **"match these."** The import is queued. **"How did it go?"** Two matched, one duplicate reference refused.
5. **(1:50)** **"B-203's geyser isn't heating, it's urgent."** The ticket is opened, and a `ticket.opened` event goes out.
6. **(2:10)** **"Raise next month's invoices."** It states the plan share and asks first. Then **"void invoice INV-…"**: type the number to confirm.
7. **(2:35)** Switch to ChatGPT and ask **"how are we doing?"** The same dashboard appears. Close: each agency's data is apart, every action is checked against your role, and the price is below.

## Price

| Plan | Price | Units | Tool calls / month | Heavy jobs / month | Members |
| --- | --- | --- | --- | --- | --- |
| Starter | $0 | 10 | 500 | 4 | 2 |
| Growth | $39 a month (about Rs 11,000) | 150 | 8,000 | 40 | 10 |
| Agency | $149 a month | 1,000 | 40,000 | 200 | 50 |

A heavy job is one month's invoicing (with its reminder runs) or one bank statement.

**The costs behind it.** At small scale everything fits in the free plans. A paying Growth agency with 150 units makes about 3,000 calls, 2 heavy jobs and 300 reminder-run steps a month. On paid plans, that comes to well under $1 of Workers, Queues and Workflows usage, plus its share of a Neon Launch compute (about $19 a month, shared by every agency on the shared tier). The fixed costs are Cloudflare Workers Paid ($5 a month), Neon Launch (about $19 a month) and a domain. Ten Growth agencies ($390) cover them many times over. The price is set by value, not cost. Chasing rent and matching statements takes an office assistant several days a month, and Growth costs less than one of those days. Units are the limit because agencies already price their own fees per unit.

**For a single bespoke client**, quote a setup fee for onboarding (importing their buildings, units, tenants and leases, and wiring the overdue webhook to their WhatsApp sender), then the Growth or Agency plan. CLIENT.md has the proposal.

## The project defence (talking points, in your own words)

- **One tool end to end: `record_payment`.** The token is checked (audience, scope `stockroom:write`), then the company and role come from D1. The guard checks the rate limit and the plan, and writes the audit row. The Zod schema refuses a negative amount. `getInvoice` runs under RLS with `WHERE org_id`, then come the balance and future-date checks. The insert hits the per-company unique reference, and a duplicate returns "already recorded". `sendEvent("payment")` wakes the reminder run, which re-checks and ends as `paid`.
- **One tenant-isolation decision.** Bank references are unique per company (`UNIQUE (org_id, reference)`), not globally. With a global rule, agency B's import could fail because agency A once recorded the same reference. That error would tell B that the reference exists somewhere else, and it would break B's import. Shown by the data matrix and the cross-tenant suite.
- **One change I made.** The duplicate-reference fix found by the tests (CHANGELOG.md): a repeated reference in one statement was "unmatched" instead of "duplicate", because the first row had already paid the invoice. Duplicates are now checked before matching.

## Resources this step shares, and why (free-plan limits)

- **Sign-in database (D1).** The free plan allows 10 D1 databases, and steps 4 to 13 use all 10. So steps 14 to 21 share step 13's `learn-mcp-step-13-auth`, and with it `BETTER_AUTH_SECRET` (Better Auth encrypts its signing keys with it). The auth migrations stay additive so every sharing step keeps working. One account signs in to all of them, and a company has the same ID in each. Each step's business data still lives on its **own Neon branch**, so step N never reads step M's rows.
- **No Hyperdrive.** The account's free plan allows 10 Hyperdrive configs, and steps 6 to 10 use 9 of them. So from step 11 the Worker connects to Neon's pooled endpoint, with the connection strings as Worker secrets (`APP_DATABASE_URL`, `APP_DATABASE_URL_ENTERPRISE_1`) for the least-privileged `stockroom_app` role, in place of a Hyperdrive binding. Row-level security, `forTenant` and the tenant router are unchanged; what is lost is Hyperdrive's connection pooling at the edge, so each transaction opens a fresh connection (slower, not less safe).
- **KV:** the capstone has its own namespaces for production and staging.
- **Staging sign-in.** The staging Worker uses step 12's sign-in database (`learn-mcp-step-12-auth`), because no new D1 database can be created. Production and staging still share nothing else: they have their own Neon branch, KV, queues, Workflow, rate-limit namespace and secrets.
- **What the step owns:** its Worker, its Neon branch, its Durable Object classes, its queues, its Workflow, its KV namespaces and its own Neon project, and its rate-limit namespace.

The options for each limit are in [docs/costs-and-cleanup.md](../docs/costs-and-cleanup.md).
