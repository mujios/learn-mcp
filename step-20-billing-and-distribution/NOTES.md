# Step 20 notes: Billing and distribution

**Live MCP URL:** https://learn-mcp-step-20.mujtabamcp.workers.dev/mcp

Stockroom can now charge for the server. Each company has a plan, every tool call is counted against it on the server, upgrades are paid on Stripe's own page outside the chat, and only Stripe's signed webhook changes a plan. `DISTRIBUTION.md` holds the directory submission pack.

**Stripe runs in test mode only:** the server refuses any key that isn't `sk_test_`, and any live-mode event.

**Setup:** production only, like step 19. Step 13's sign-in database; Neon branch `step-20` (the 10th and last branch of the second project).

## Plans

| Plan | Price | Tool calls / month | Heavy jobs / month | Members |
| --- | --- | --- | --- | --- |
| Free | $0 | 300 | 2 | 3 |
| Pro | $29 | 5,000 | 20 | 10 |
| Business | $99 | 25,000 | 100 | 50 |

A heavy job is one year in a year-end report, or one bulk import. Every company starts on Free, and a cancelled plan returns to Free.

**Costs.** Workers bill about $0.30 per million requests plus CPU time, and Neon bills compute time. Even Business's 25,000 calls cost cents. The meters guard against the costly parts: heavy jobs run long Workflows and queue batches, and members multiply both.

**Book lesson 20.15, "where does the check of who has paid go?"** On the server, at the start of every tool call. Never in the widget, the model or the client.

## How it works

| Piece | What it does |
| --- | --- |
| `plans`, `company_plans` (migration 016) | The price list, and each company's plan. Billing lives in the **shared** database, even for enterprise companies, because the webhook must find a company before it knows where its data is |
| `CompanyUsage` Durable Object, `org:<orgId>` | Counts this month's tool calls and heavy jobs. `consume()` reads, compares and writes with no `await` in between, so concurrent calls are counted one at a time |
| The guard (`src/security/guard.ts`) | At the start of every call, after the permission check: spends one tool call, or refuses with "Plan limit reached…", the reset date, and an upgrade path. An admin gets a Checkout link; a member is told to ask an admin. `get_my_plan` and `upgrade_plan` are exempt, so a company at its limit can still fix it |
| `get_my_plan` and its widget | Plan, usage bars, reset date and the bigger plans. **No checkout inside** |
| `upgrade_plan` (admins) | Creates the Checkout session **on the server** for the signed-in company and records it against that company (`checkout_sessions`). Then returns `input_required` with a **URL-mode elicitation** that opens Stripe Checkout, or a plain link for clients without it. It never changes the plan |
| `POST /billing/stripe/webhook` | Verifies Stripe's signature (HMAC-SHA256 of the raw body, 5-minute tolerance, constant-time compare). Finds the company only through two narrow SECURITY DEFINER lookups of IDs the server recorded. Then, in one transaction as that company: records the event ID (twice means once), skips an event older than the last one applied, and sets the plan from **our** checkout record or price list. Clears the cached plan |
| Costly work | `start_sales_report` and `bulk_import_orders` ask the user to confirm when the work uses ≥ 25% of the month's heavy jobs (or the last of them). The form states the share ("uses 1 of the Free plan's 2 heavy jobs this month (50%), leaving 1"), using step 16's sealed `requestState` helper, with the token fallback. `generate_sales_report` spends its years (it already confirms multi-year runs). Spending is atomic and refunded if the work doesn't start |
| Run-time checks | Imports and reports record `plan_at_start`. The queue consumer and the Workflow re-read the plan from Neon and **stop with the reason** if it went down. That covers a run that was queued, and one that waited for a confirmation |
| Members | `invite_member` counts members plus open invitations against the plan |
| `/pricing`, `/privacy`, `/terms` | Public pages, drawn from `src/billing/catalog.ts`. A test checks the catalogue matches the database |
| `yarn stripe:setup` | Test mode only, safe to re-run. Creates the products and monthly prices (by lookup key), writes their IDs into `plans`, and with `--webhook` creates the endpoint for the three events and stores its signing secret in `.env` (never printed) |

## The billing tests (all required by the step): 18 in `test/billing.test.ts`

- **A member who isn't an admin can't upgrade:** "Forbidden (403)", and no Checkout session is recorded.
- **A session recorded for company A can't change company B's plan, even when its metadata and `client_reference_id` name B:** A becomes Pro and B stays Free.
- **The same event delivered twice changes the plan once:** the second gets "already processed", and one row is kept.
- **An older event after a newer one doesn't undo it:** a cancellation stays cancelled.
- **Twenty tool calls at once can't pass the limit:** with 10 calls left, exactly 10 succeed and 10 get "Plan limit reached", and the meter ends at exactly 300.
- **A cancellation stops queued work:**
  - an import queued on Pro is refused at the consumer, with "plan changed from pro to free", and no orders are written;
  - a report run started on Pro stops at the Workflow's plan check with the same reason.
- **Also:**
  - unsigned, wrongly signed, replayed and live-mode webhooks are rejected;
  - a webhook for an unknown session changes nothing;
  - URL-mode elicitation when the client supports it, a link otherwise, and an open session is reused;
  - the limit message for members and admins;
  - `get_my_plan` works at the limit;
  - one company's usage never touches another's;
  - the member cap;
  - the costly-work confirmation and refusal;
  - the public price list matches the database.

Updated tests:
- the tool list (38 tools);
- the data matrix (23 company tables under forced RLS, and the only definer functions are the two billing lookups, each returning one `text`);
- the task and invitation tests put their companies on Business, since they are about tasks and invitations, not limits.

**Total: 338 passing** (run in Linux in Docker, as CI does).

## Live: 89/89 checks, isolation 10/10 (5 Dec 2026)

Deployed as `learn-mcp-step-20`, with migration 016 on the `step-20` branch.

**Stripe (test mode):**
- `yarn stripe:setup` created the Pro and Business products and monthly prices, wrote their IDs into `plans`, and created the webhook endpoint for the three events.
- Its signing secret went from `.env` to the Worker without being printed.

**The demo companies.** The two smoke-test companies were comped to Business with `yarn billing:set-plan` (the operator command for reviewer and demo accounts; no payment, no Stripe subscription). Their checks run many reports and imports, more than Free's 2 heavy jobs.

**Checks.** The smoke script re-runs every live check from steps 4 to 19 (81), plus 8 for billing:
- `/pricing` lists the three plans;
- an unsigned webhook is rejected (400);
- `get_my_plan` shows Business and this month's usage;
- upgrading to your own plan is refused;
- **a brand-new company starts on Free, and `upgrade_plan` creates a real Stripe test Checkout session**: a link, or a URL-mode elicitation when the client supports it;
- **the plan doesn't change until Stripe's webhook says so.**

`yarn check:live` passes 10/10. Its new companies are on Free, so the report confirmation is exercised too.

**The test purchase is yours.** Pay with the card `4242 4242 4242 4242` from Claude or ChatGPT (walkthrough below); Stripe's webhook then moves the company to Pro.

## Directory submission

See [DISTRIBUTION.md](DISTRIBUTION.md):
- the listing text;
- the Claude and ChatGPT checklists with their status;
- the reviewer test account plan;
- the screenshots to take;
- the privacy and terms drafts (live at `/privacy` and `/terms`);
- what's still missing before a real submission.

## Run, test and deploy (with yarn)

```bash
cd step-20-billing-and-distribution
yarn install
TEST_DATABASE_URL=postgresql://admin:...@localhost:55432/postgres yarn db:setup:test
yarn build:widgets && yarn typecheck && yarn test

# Stripe (test mode): STRIPE_SECRET_KEY=sk_test_... in .env, then after the first deploy:
yarn stripe:setup --production --webhook https://learn-mcp-step-20.mujtabamcp.workers.dev/billing/stripe/webhook
# production (step-20 branch; step 13's D1 and its shared secret):
npx wrangler queues create learn-mcp-step-20-order-imports    # and -dlq, -events
yarn db:migrate:all:production && yarn db:app-role:production
yarn deploy --secrets-file <JSON: BETTER_AUTH_SECRET, CONFIRMATION_KEY, APP_DATABASE_URL(_ENTERPRISE_1), STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET>
```

## Walkthrough for the screenshots (after deploy)

1. **A limit:** as the Free company, use up the 2 heavy jobs (two reports), then ask for a third. You get "Plan limit reached" with an upgrade link.
2. **Upgrade:** "Upgrade to Pro". Claude opens Stripe Checkout; ChatGPT gives the link. Pay with test card `4242 4242 4242 4242`, any future expiry, any CVC.
3. **Check:** "What plan are we on?" shows `get_my_plan` with Pro and the new limits.
4. Take `claude.png` and `chatgpt.png`, each showing the limit being reached and `get_my_plan` after the upgrade.

## Resources this step shares, and why (free-plan limits)

- **Sign-in database (D1).** The free plan allows 10 D1 databases, and steps 4 to 13 use all 10. So steps 14 to 21 share step 13's `learn-mcp-step-13-auth`, and with it `BETTER_AUTH_SECRET` (Better Auth encrypts its signing keys with it). The auth migrations stay additive so every sharing step keeps working. One account signs in to all of them, and a company has the same ID in each. Each step's business data still lives on its **own Neon branch**, so step N never reads step M's rows.
- **No Hyperdrive.** The account's free plan allows 10 Hyperdrive configs, and steps 6 to 10 use 9 of them. So from step 11 the Worker connects to Neon's pooled endpoint, with the connection strings as Worker secrets (`APP_DATABASE_URL`, `APP_DATABASE_URL_ENTERPRISE_1`) for the least-privileged `stockroom_app` role, in place of a Hyperdrive binding. Row-level security, `forTenant` and the tenant router are unchanged; what is lost is Hyperdrive's connection pooling at the edge, so each transaction opens a fresh connection (slower, not less safe).
- **KV (`CACHE`).** One namespace is shared by steps 11 to 20, not a new one per step. Keys start with the company (`org:<orgId>:settings`, `:placement`, `:plan`), and with the shared sign-in database (from step 14) a company has the same ID in each step. So a cached entry written by one step can be read by another until it expires (60 seconds for placement, a few minutes for settings). No other company's data can appear, but one step's settings can briefly show in another. This isn't forced by a free-plan limit, so it can be fixed with a namespace per step.
- **What the step owns:** its Worker, its Neon branch, its Durable Object classes, its queues and Workflow, and its rate-limit namespace.

The options for each limit are in [docs/costs-and-cleanup.md](../docs/costs-and-cleanup.md).
