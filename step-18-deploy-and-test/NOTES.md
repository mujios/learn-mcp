# Step 18 notes: Deploying and testing on claude.ai, Claude Desktop and ChatGPT

**Live MCP URL (production):** https://learn-mcp-step-18.mujtabamcp.workers.dev/mcp
**Staging:** https://learn-mcp-step-18-staging.mujtabamcp.workers.dev/mcp

**Project defence (milestone 5):** _(add the video link here)_

Step 18 takes the server live the way a paying client needs it:
- staging and production that share nothing;
- a pipeline that tests, releases to staging, gates on isolation and evals, then releases to production as a canary after my approval;
- a rollback that takes seconds;
- a cross-client test plan.

The details are in [RELEASE.md](RELEASE.md) (environments, pipeline setup, release checklist, rollback, what to watch) and [TEST-PLAN.md](TEST-PLAN.md) (45 manual checks per client).

## Environments

| | staging | production |
| --- | --- | --- |
| Worker | `learn-mcp-step-18-staging` (`env.staging` in `wrangler.jsonc`) | `learn-mcp-step-18` (top level) |
| Sign-in database | `learn-mcp-step-12-auth` | `learn-mcp-step-13-auth` |
| Neon branch | `step-18-staging`, from the empty `main`, migrated from scratch | `step-18`, from `step-17` |
| KV, queues, Workflow, rate limit | its own | its own |
| `BETTER_AUTH_SECRET` | step 12 database's (repo-root `.env.staging-auth`, git-ignored) | step 13 database's (`.env.shared-auth`) |

**Decisions and trade-offs:**
- **Staging's sign-in database.** The free plan's 10 D1 databases are all in use, so staging reuses step 12's.
  - Two Workers on one sign-in database must share one `BETTER_AUTH_SECRET`, and step 12's was never saved. So step 12 got a new secret and its old signing key was deleted (Better Auth made a new one).
  - Step 12's users and data are untouched. Its live checks pass afterwards (**32/32**), and anyone connected to step 12 reconnects once.
  - Production's sign-in database is never shared with staging.
- **No custom domain.** This account has no domain. RELEASE.md shows the two lines that add one.
- **No database passwords in CI.** Neon migrations are a reviewed release step done before the code that needs them, and must be additive so a rollback stays safe. So GitHub never holds a database owner password. CI applies the D1 sign-in migrations through the Cloudflare token.

## What changed in the code

| Area | Change |
| --- | --- |
| `wrangler.jsonc` | `env.staging` repeats every binding with staging's own resource (bindings aren't inherited). Production's rate-limit namespace is 1018, staging's 1118 |
| `scripts/database-url.ts` | Three stages (`dev`, `staging`, `production`). Every stage's `.env` names carry its suffix (`_STAGING`, `_PRODUCTION`). A script refuses two stages that point at one Neon branch. Wrangler flags per stage (`--local`, `--remote`, `--remote --env staging`) |
| Database scripts | `--staging` everywhere: `db:migrate:staging`, `db:migrate:all:staging`, `db:app-role:staging`, `db:create-dedicated --staging`, `db:seed:staging`, `embed:staging`, `db:migrate:remote:staging`. They find companies through the `AUTH_DB` binding, so `--env staging` reaches staging's sign-in database |
| `package.json` | `deploy:staging`, `deployments`, `rollback` (and staging versions), `check:live`; version 18.0.0 |
| `scripts/oauth-client.ts` | One OAuth (PKCE) and MCP client for scripts that talk to a deployed server. With `WORKERS_VERSION_OVERRIDE` it pins every request to one Worker version, for canary checks |
| `scripts/check-live-isolation.ts` | The release gate: two new users, two companies, 10 checks (below) |
| `.github/workflows/step-18-release.yml` | Test, then staging, then gate, then approved production canary, then promote or roll back |
| Server | `SERVER_INFO.version` is 18.0.0, kept in step with `package.json` and `CHANGELOG.md` |

## Checks

- **Tests:** 296/296 in 17 files (run in Linux in Docker, as in CI). The type check is clean.
- **Staging live checks:** **74/74**. The smoke script signs in two demo companies through OAuth, seeds them on the staging branch (`db:seed:staging`, `embed:staging`), and re-runs every live check from steps 4 to 16.
- **Live isolation gate on staging (`yarn check:live`): 10/10.**
  - without a token, 401;
  - two new users, each in their own company;
  - A's playbook saved and read back, and B never sees it;
  - A's audit log has A's change, and B's has none of A's calls;
  - A's report: B gets the same answer as for a made-up ID, as a tool and as a task.
- **Production live checks:** **74/74**, and the isolation gate **10/10**.
- **Step 12 after its secret change:** 32/32.

## Practice rollback

Done on production on 4 Dec 2026, with the same commands the pipeline runs. 18.0.1 changes only the version number, so the practice risked nothing.

| # | Time (UTC) | What | Command | Result |
| --- | --- | --- | --- | --- |
| 1 | 14:04 | Release 18.0.0 | `yarn deploy` (secrets uploaded with it) | Version `8dcde4f2` at 100%. Live checks 74/74, isolation gate 10/10 |
| 2 | 14:16 | Upload 18.0.1, serving nothing yet | `wrangler versions upload --tag practice-18-0-1` | Version `a8d0fb91` |
| 3 | 14:16 | **Canary** | `wrangler versions deploy a8d0fb91@10 8dcde4f2@90 -y` | 10% of traffic on 18.0.1 |
| 4 | 14:17 | Checks **pinned to the canary** | `WORKERS_VERSION_OVERRIDE=learn-mcp-step-18="a8d0fb91…" yarn check:live …` | 10/10 |
| 5 | 14:18 | Promote | `wrangler versions deploy a8d0fb91@100 -y` | 18.0.1 at 100% |
| 6 | 14:18 | **Rollback**, as if 18.0.1 had a problem | `wrangler rollback 8dcde4f2 --message "practice rollback: 18.0.1 -> 18.0.0" -y` (`yarn rollback`) | **11 seconds**. 18.0.0 at 100%, `/mcp` answers 401 as it should |
| 7 | 14:19 | Check after rollback | `yarn check:live …` | 10/10 |
| 8 | 14:20 | Roll forward (18.0.1 was fine, and the repo is at 18.0.1) | `wrangler versions deploy a8d0fb91@100 -y` | 18.0.1 at 100% |

What this showed:
- **Rollback is code only.** It is instant because it switches which uploaded version serves traffic. The data, secrets, queues and Durable Objects stayed as they were, and the checks passed on both versions. This is why RELEASE.md insists on additive migrations.
- **`yarn deployments` is the record.** It lists every switch with its message, which is the history to look at in an incident.

## Cross-client test plan

[TEST-PLAN.md](TEST-PLAN.md): 45 checks in each of claude.ai, Claude Desktop and ChatGPT. They cover:
- every tool and the four widgets;
- the two skills;
- confirmations;
- the audit log, imports, reports, tasks and events;
- signing in as company B;
- the injected note.

Results go in the plan's tables, and the screenshots come from sections 2 and 4 on production.

## Run, test and deploy (with yarn)

```bash
cd step-18-deploy-and-test
yarn install
TEST_DATABASE_URL=postgresql://admin:...@localhost:55432/postgres yarn db:setup:test   # a local Postgres
yarn typecheck && yarn test

# staging (once: queues, Neon branch, roles; then each release)
npx wrangler queues create learn-mcp-step-18-staging-order-imports   # and -dlq, -events
yarn db:migrate:all:staging && yarn db:app-role:staging
yarn db:create-dedicated --binding HYPERDRIVE_ENTERPRISE_1 --staging
yarn db:migrate:remote:staging
yarn deploy:staging --secrets-file <JSON: BETTER_AUTH_SECRET, CONFIRMATION_KEY, APP_DATABASE_URL, APP_DATABASE_URL_ENTERPRISE_1>
yarn check:live https://learn-mcp-step-18-staging.mujtabamcp.workers.dev

# production: the same without :staging, then
yarn deploy --secrets-file <JSON>
yarn check:live https://learn-mcp-step-18.mujtabamcp.workers.dev
yarn deployments
```

## Resources this step shares, and why (free-plan limits)

- **Sign-in database (D1).** The free plan allows 10 D1 databases, and steps 4 to 13 use all 10. So steps 14 to 21 share step 13's `learn-mcp-step-13-auth`, and with it `BETTER_AUTH_SECRET` (Better Auth encrypts its signing keys with it). The auth migrations stay additive so every sharing step keeps working. One account signs in to all of them, and a company has the same ID in each. Each step's business data still lives on its **own Neon branch**, so step N never reads step M's rows.
- **No Hyperdrive.** The account's free plan allows 10 Hyperdrive configs, and steps 6 to 10 use 9 of them. So from step 11 the Worker connects to Neon's pooled endpoint, with the connection strings as Worker secrets (`APP_DATABASE_URL`, `APP_DATABASE_URL_ENTERPRISE_1`) for the least-privileged `stockroom_app` role, in place of a Hyperdrive binding. Row-level security, `forTenant` and the tenant router are unchanged; what is lost is Hyperdrive's connection pooling at the edge, so each transaction opens a fresh connection (slower, not less safe).
- **KV (`CACHE`).** One namespace is shared by steps 11 to 20, not a new one per step. Keys start with the company (`org:<orgId>:settings`, `:placement`, `:plan`), and with the shared sign-in database (from step 14) a company has the same ID in each step. So a cached entry written by one step can be read by another until it expires (60 seconds for placement, a few minutes for settings). No other company's data can appear, but one step's settings can briefly show in another. This isn't forced by a free-plan limit, so it can be fixed with a namespace per step.
- **Staging sign-in.** The staging Worker uses step 12's sign-in database (`learn-mcp-step-12-auth`), because no new D1 database can be created. Production and staging still share nothing else: they have their own Neon branch, KV, queues, Workflow, rate-limit namespace and secrets.
- **What the step owns:** its Worker, its Neon branch, its Durable Object classes, its queues and Workflow, and its rate-limit namespace.

The options for each limit are in [docs/costs-and-cleanup.md](../docs/costs-and-cleanup.md).
