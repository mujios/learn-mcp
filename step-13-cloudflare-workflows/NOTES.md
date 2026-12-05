# Step 13 notes: Durable jobs with Cloudflare Workflows

**Live MCP URL:** https://learn-mcp-step-13.mujtabamcp.workers.dev/mcp (deployed 3 December 2026; 38 live checks passed: see "Tested live")

Steps 7 to 12 still apply; see [TENANCY.md](TENANCY.md), which now lists the Workflow. As in steps 11 and 12, this step connects to Neon without Hyperdrive (the account's free plan allows 10 configs, all used by steps 6 to 10).

## Workflows in plain words

- **Durable execution.** A Workflow's `run()` is a list of named **steps** (`step.do("name", …)`). Each finished step's result is **saved**. If the Worker crashes or is redeployed mid-job, the instance runs `run()` again, and every finished step hands back its saved result instead of running again. The job picks up where it stopped.
- **Retries.** A step that throws is retried (here 3 times, waiting 5, 10 and 20 seconds). So every step must be **idempotent**: running it twice must give the same result.
- **Waiting is free.** `step.sleep` waits for a time, and `step.waitForEvent` waits for an outside event. While waiting, the instance is asleep and uses no CPU, for minutes or days.
- **An instance** is one run, with its own ID and a status that any copy of the Worker can look up.
- **Workflow, Queue or Durable Object.** A Workflow is one job with ordered steps, waits and a status: this report. A Queue (step 12) is many independent pieces of work. A Durable Object (step 11) is small per-user state that must always be exact.

## What I built

| Piece | Where | What it does |
| --- | --- | --- |
| `SalesReportWorkflow` | [src/reports/workflow.ts](src/reports/workflow.ts) | The job, defined in the same Worker as `/mcp` and bound as `SALES_REPORT` (`learn-mcp-step-13-sales-report` in [wrangler.jsonc](wrangler.jsonc)) |
| Table | [db/migrations/012_sales_reports.sql](db/migrations/012_sales_reports.sql) | `sales_reports`: one row per run, keyed `(org_id, report_id)`, where `report_id` is the instance ID. `status`, `current_step`, `summary` (JSON), `reason`, `approved_by`. Forced RLS |
| Tools | [src/tools/reports.ts](src/tools/reports.ts) | `start_sales_report` (returns the run ID at once), `get_report_status` (read-only: status, current step, Workflow status, reason, summary), `approve_report` (admin only) |

## The steps, and why each is safe to run twice

| Step | Saves | Idempotent because |
| --- | --- | --- |
| `check the request` | the company's database name | Read-only. It re-reads the run **as that company** and must find a row started by the envelope's user, or it throws `NonRetryableError`: a run that doesn't match its company's table touches nothing, ever |
| `read 2026-01` … `read 2026-12` | one month's totals by product and customer (a page of the year) | Reads, plus setting `current_step` to "reading 2026-03", the same value each time. A crash in May resumes at May: January to April are saved |
| `compute the summary` | totals by month, top 5 products and customers | Pure arithmetic on the saved pages |
| `save the report` | — | `UPDATE … WHERE status = 'running'`: the second run changes nothing |
| `wait for approval` | the approval event | `step.waitForEvent("approval", 7 days)`. The instance sleeps, at no cost, until `approve_report` sends the event. With no approval in 7 days, the report becomes `expired` |
| `publish` | `published` or `refused` | Guarded by `status = 'awaiting_approval'`, and it **re-checks authority now** (below) |

If a step runs out of retries, the run catches it and a final step marks the report **`failed`** with the reason, so nobody waits for a report that won't come.

## Tenant isolation and authority

- **The params are the tenant envelope** (`orgId`, `userId`, `requestId`) plus the report ID and year. Every step queries through the tenant router for that company, under RLS.
- **The company's table comes first.** `start_sales_report` writes the `sales_reports` row *before* creating the instance. `get_report_status` and `approve_report` look the run up in the caller's company table first, and only then ask the Workflow binding about it. A run ID from another company is "No report …" before any instance is touched. Instance IDs are global to the account, so this order matters.
- **Authority is checked at the moment of publishing,** not when the report was started or approved (AGENTS.md: "Authority at run time"). The `publish` step reads D1 and refuses with a reason if:
  - the approver is no longer an admin of the company: *"Not published: the approver is no longer an admin of the company."*
  - the person who started the report has left the company.
- **Who can do what.** Anyone in the company can start a report and follow it, and only admins can approve. `start_sales_report` and `approve_report` are write tools, so step 11's per-user rate limit applies.

## Tests (`test/reports.test.ts`, 9)

- **The summary:** it adds up a year and ranks products and customers by revenue.
- **One real run, end to end through the tools, against Neon:**
  1. `start_sales_report` answers at once.
  2. `get_report_status` is polled while the run reads 12 real months, until it reaches `awaiting_approval` with a 12-month summary.
  3. `approve_report` is sent, and the report becomes `published`.
- **Single runs driven by the Workflow test introspector,** with month pages mocked so they run fast:
  - an admin's approval publishes;
  - a member's approval is refused at publish time;
  - a starter who left the company gets the report refused;
  - a step that keeps failing ("database unreachable") is retried, then the report is marked `failed`;
  - a forced approval timeout marks it `expired`;
  - a run whose envelope names another company's admin errors in its first step, with the report row untouched;
  - over the tools: another company gets "No report …" from both `get_report_status` and `approve_report`, a member's approval gets 403, and a report still being built can't be approved.

**Instance status while waiting:** while an instance waits for its event, both the deployed service and Miniflare reported its status as `running` (checked live on 3 December 2026), not `waiting`. So the tests, and `get_report_status`'s own `status` field, rely on the report's row in Neon (`awaiting_approval`), the source of truth either way.

The data matrix now covers `sales_reports` (17 company tables), and the tool-list test expects the three new tools.

## Branches

**Production:** the Neon branch `step-13` (`br-wild-violet-bdh9lmh6`, endpoint `ep-wandering-base-bdce6dn7`), made from `step-12` on 3 December 2026. **Development** uses the shared dev branch, where migration 012 was applied first.

## Run, test and deploy (with yarn)

```bash
cd step-13-cloudflare-workflows
yarn install
cp .env.example .env
yarn db:migrate:all && yarn db:app-role && yarn db:migrate:local
yarn typecheck
yarn test
yarn dev

# production (step-13 branch; no Hyperdrive). The Workflow is created by the deploy itself.
npx wrangler queues create learn-mcp-step-13-order-imports
npx wrangler queues create learn-mcp-step-13-order-imports-dlq
yarn db:migrate:all:production && yarn db:app-role:production
yarn db:create-dedicated --binding HYPERDRIVE_ENTERPRISE_1 --production
yarn db:migrate:remote
yarn deploy --secrets-file <JSON: BETTER_AUTH_SECRET, APP_DATABASE_URL, APP_DATABASE_URL_ENTERPRISE_1>
```

## Try it in Claude and ChatGPT

As Demo A (an admin):
1. "Build our 2026 year-end sales report." The model calls `start_sales_report` and answers at once with a run ID.
2. "How's the report going?" Ask a few times: the step moves through "reading 2026-03" and so on, then "waiting for approval", with revenue, orders and the top products and customers.
3. "Approve and publish it." The model confirms, calls `approve_report`, and the status becomes `published`.
4. Signed in as a member, "approve it" is refused with "Forbidden (403)". As the other demo company, the run ID gives "No report …".

**In the Cloudflare dashboard:** **Workers & Pages → Workflows → learn-mcp-step-13-sales-report** lists every instance with its status. Opening one shows each step, its output, its retries and how long it took, and a paused instance shows the `wait for approval` step as pending.

**To see a retry for real:** start a report, then pause the `step-13` Neon branch's compute (or briefly revoke the `stockroom_app` password). The month step fails and the dashboard shows it retrying with growing delays. Restore access, and the instance continues from that month.

Screenshots: `claude.png` and `chatgpt.png`, showing a report started, checked until it's built, and approved.

## Tested live (3 December 2026)

The queues `learn-mcp-step-13-order-imports` and `…-dlq` were created, migration 012 ran on the `step-13` production branch (shared and dedicated databases), and the deploy created the `learn-mcp-step-13-sales-report` Workflow. With the two demo accounts seeded, the live server passed **38 of 38 checks**:
- **The report:** `start_sales_report` answered at once. The live Workflow read 2026 month by month ("reading 2026-01", "reading 2026-04", … as the steps went by), saved a 12-month summary (revenue 3,966,243) and waited for approval.
- **Isolation:** company B could neither see nor approve A's report.
- **Publishing:** A's admin approved it, and the publish step re-checked authority and published it.
- **Earlier steps:** all still pass: imports through the queue, drafts, the rate limit (refused exactly at write 21), skills, widgets and search.

**Update (4 December 2026):** step 14 onward share this step's sign-in database (the free plan's 10-database limit). Workers sharing it must share `BETTER_AUTH_SECRET`, so this Worker's secret was replaced by the shared one (in the repo's git-ignored `.env.shared-auth`), and the old token-signing key was deleted so a new one was made. Connected clients had to reconnect once. See step 14's NOTES.md.

## Resources this step shares, and why (free-plan limits)

- **No Hyperdrive.** The account's free plan allows 10 Hyperdrive configs, and steps 6 to 10 use 9 of them. So from step 11 the Worker connects to Neon's pooled endpoint, with the connection strings as Worker secrets (`APP_DATABASE_URL`, `APP_DATABASE_URL_ENTERPRISE_1`) for the least-privileged `stockroom_app` role, in place of a Hyperdrive binding. Row-level security, `forTenant` and the tenant router are unchanged; what is lost is Hyperdrive's connection pooling at the edge, so each transaction opens a fresh connection (slower, not less safe).
- **KV (`CACHE`).** One namespace is shared by steps 11 to 20, not a new one per step. Keys start with the company (`org:<orgId>:settings`, `:placement`, `:plan`), and with the shared sign-in database (from step 14) a company has the same ID in each step. So a cached entry written by one step can be read by another until it expires (60 seconds for placement, a few minutes for settings). No other company's data can appear, but one step's settings can briefly show in another. This isn't forced by a free-plan limit, so it can be fixed with a namespace per step.
- **What the step owns:** its Worker, its Neon branch, its Durable Object classes, its queues and Workflow, and its rate-limit namespace.

The options for each limit are in [docs/costs-and-cleanup.md](../docs/costs-and-cleanup.md).
