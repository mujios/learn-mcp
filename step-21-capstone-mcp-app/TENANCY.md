# TENANCY.md: how Stockroom Lettings keeps each agency's data apart

**Applies to:** every tool, cache key, object, queue message, Workflow run, event and log line.

Stockroom Lettings is sold to many landlords and letting agencies. Each agency is a **company**, which is the multi-tenancy sense of "tenant". (The people renting the flats are called **renters** in the database and "tenants" in the tools, to keep the two apart; see NOTES.md.) One server serves every company. So the most important property of the system is that no company can ever see or change another's data. That includes the renters' names and phone numbers and every rupee of rent.

## Decision: pool by default, silo for an enterprise tier

This step keeps the step 7 decision and its reasons: shared tables with forced row-level security for most companies, and a dedicated Neon database for an "enterprise" tier, behind one tenant router.

- **Why pool.** Small agencies manage tens of units each, so one shared database means one compute and one migration run. A new agency needs no setup. The one real risk is a missing filter, and it is covered three times: every query says `WHERE org_id = $1`; forced RLS filters again in Postgres; and the data matrix proves each layer on its own.
- **Why silo is offered.** A large agency, or a building owner with a compliance department, may require its tenants' personal data in a database of its own, with its own backups and deletion on demand. The router (`src/tenant/router.ts`) maps the company to the `HYPERDRIVE_ENTERPRISE_1` database. Tools never know which tier they use, and the same migrations run on every database (`yarn db:migrate:all`).

## The tenant context, once per request

`src/tenant/resolve.ts` builds the context after the token is verified. `orgId` comes from the token's `org_id`, which the user chose when connecting. `userId` comes from `sub`. The **role and the membership itself are read from D1 on every request**, so a demotion or a removal applies on the next call. `tier` and `database` come from the `tenants` directory, cached in KV under `org:<orgId>:placement`. No tool takes a company or user ID; an `org_id` argument is not in any schema and is ignored.

## Every place the server touches company data

| Where | What | How it gets the company |
| --- | --- | --- |
| `list_properties`, `list_units`, `list_tenants`, `add_property`, `add_unit`, `add_tenant` | Neon `properties`, `units`, `renters` | Router → `forTenant` (company set per transaction, RLS) + `WHERE org_id = $1`. Name searches escape `%` and `_` |
| `get_lease`, `create_lease`, `end_lease` | Neon `leases` (one active lease per unit: a partial unique index) | Same. A lease found by unit or tenant name is looked up in the caller's company only |
| `rent_roll`, `record_payment`, `issue_rent_invoices`, `void_invoice` | Neon `rent_invoices`, `payments` | Same. Balances are computed from payments, never stored. A bank reference is unique **per company**, so two agencies can hold the same reference |
| `get_reminder_status` and the `RentReminderWorkflow` | Neon `rent_reminders`, Workflow instances | A run ID is only looked up in the caller's company's table. The Workflow's params are the tenant envelope. Its first step re-reads the run **as that company** and stops for good unless that user started it. Before every reminder it re-checks, in D1, that the starter is still a member and a manager, then the plan and the invoice as that company. A removal or a demotion partway through a run stops it (tested) |
| `import_bank_statement`, `get_import_status` and the bank-imports queue consumer | Neon `imports`, `import_rows`, `payments` | Each message carries the envelope. The consumer re-reads the import as that company, re-checks the starter's membership, role and plan, then matches only against **that company's** open invoices |
| `list_tickets`, `get_ticket`, `open_ticket`, `update_ticket` | Neon `maintenance_tickets` | Router → `forTenant` + `WHERE org_id = $1`. The ticket form lists only the caller's units |
| `portfolio_dashboard` | Neon, every panel in one read-only transaction | The same, panel by panel; proven by the data matrix (layer 2, each panel with RLS bypassed) |
| Widgets: rent roll, lease card, ticket form, dashboard, plan usage | `ui://stockroom-lettings/…` | The HTML is identical for every company and holds no data. Every call a widget makes goes back through the host with the user's own token |
| Events: `events/poll`, `events/subscribe`, `list_recent_events` | Neon `events`, `event_subscribers`; webhooks in each user's `UserState` | The log is numbered per company, so cursors never cross. Fan-out reads only that company's subscribers, and each delivery re-checks the subscriber is still a member |
| `UserState` Durable Object (rate limit, webhooks, spent confirmations) | Its own storage | Named `org:<orgId>:user:<userId>` from the verified context |
| `CompanyUsage` Durable Object (plan usage) | Its own storage | Named `org:<orgId>` |
| Settings, plan and placement caches | KV `org:<orgId>:settings`, `:plan`, `:placement` | `tenantKey` |
| Stripe webhook | `company_plans`, `checkout_sessions`, `stripe_events` | Finds the company only through the two definer lookups, by an ID the server recorded |
| Audit log, logs and traces | Neon `audit_log`; Workers Logs | `orgId`, `userId` and `requestId` from the context, never arguments or renters' details |

## Proof

| Suite | What it proves | Result |
| --- | --- | --- |
| `tests/tenancy/cross-tenant.test.ts` | A (shared) and B (enterprise, its own database): tier resolution; B's invoices only in B's database; a guessed ticket ID is "not found" word for word like a missing one; the same unit label in both; B's tenants, rent and tickets never in A's lists, rent roll or dashboard; KV settings apart; a query without `WHERE` still sees one company; smuggled `org_id`; switching company refused; forged token 401; removed member 403 next call; demoted admin refused; invitations need the secret link | ✅ 17 of 17 |
| `test/data-matrix.test.ts` | All 18 company tables under RLS (only A's rows, none with no company set, writes for B refused); what the app role may not do; every domain query with RLS bypassed returns the same; every read tool never shows B's marker; B's lease, invoice and ticket IDs "not found"; A can't pay or void B's invoice | ✅ all pass |
| `tests/tenancy/tenant-helpers.test.ts` | `tenantKey`, `tenantObjectName` and the envelope check refuse hostile values | ✅ all pass |
| `test/events.test.ts`, `test/widgets.test.ts`, `test/billing.test.ts` | B never sees A's events; the widget HTML is the same for both and offers only the caller's units; a Stripe event naming B in its metadata changes only A's plan | ✅ all pass |

**Whole suite: 222 of 222 pass** (`yarn test`, and in CI on every push).
