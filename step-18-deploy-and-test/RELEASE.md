# Releasing Stockroom: environments, pipeline, checklist and rollback

## The three environments

Nothing is shared between staging and production: not the sign-in database, the business data, the cache, the queues, the Workflow, the rate-limit counters or the secrets.

| | **dev** | **staging** | **production** |
| --- | --- | --- | --- |
| Runs | `yarn dev` on your machine | `learn-mcp-step-18-staging` | `learn-mcp-step-18` |
| URL | http://localhost:8787/mcp | https://learn-mcp-step-18-staging.mujtabamcp.workers.dev/mcp | https://learn-mcp-step-18.mujtabamcp.workers.dev/mcp |
| Wrangler config | top level, local | `env.staging` | top level |
| Sign-in (D1) | local file | `learn-mcp-step-12-auth`, shared only with step 12 (the free plan's 10 D1 databases are all used) | `learn-mcp-step-13-auth`, shared with steps 13 to 17 |
| Business data (Neon) | the shared dev branch, or a local Postgres for tests | branch `step-18-staging`, made from the empty `main` and migrated from scratch, so it holds no production company | branch `step-18`, made from `step-17` |
| Cache (KV) | local | its own namespace | `CACHE` |
| Queues | local | `learn-mcp-step-18-staging-*` | `learn-mcp-step-18-*` |
| Workflow | local | `learn-mcp-step-18-staging-sales-report` | `learn-mcp-step-18-sales-report` |
| Rate limit | local | namespace 1118 | namespace 1018 |
| `BETTER_AUTH_SECRET` | `.env` | the step 12 database's secret | the step 13 database's secret |
| `.env` names | `DATABASE_URL`, … | `…_STAGING` | `…_PRODUCTION` |

**Custom domain.** There's no domain on this account, so both stay on `workers.dev`. To use one (say `mcp.stockroom.example`), add it as a zone in Cloudflare, then add this to the top level of `wrangler.jsonc`:

```jsonc
"routes": [{ "pattern": "mcp.stockroom.example", "custom_domain": true }]
```

For staging, add `staging.mcp.stockroom.example` under `env.staging`. Then change each `BETTER_AUTH_URL`, deploy, and reconnect the clients: the URL is part of every access token's audience.

**Secrets** are set per environment and never committed:
- **On the Workers:** `npx wrangler secret put NAME` for production, and add `--env staging` for staging. The names are `BETTER_AUTH_SECRET`, `CONFIRMATION_KEY`, `APP_DATABASE_URL` and `APP_DATABASE_URL_ENTERPRISE_1`. A deploy keeps them.
- **Locally:** the Neon owner strings live only in your `.env`.

## Setting up the pipeline (once)

`.github/workflows/step-18-release.yml`:
- **Every push or PR to this step:** type-check, then every test, then the cross-tenant suite on its own.
- **A push to main:** deploy staging.
- **Gate:** live isolation check plus evals against staging.
- **Your approval:** a production canary, then promote, or roll back automatically.

To switch it on:
1. **Cloudflare API token.** Dashboard, then My Profile, then API Tokens, then Create Token, using the **Edit Cloudflare Workers** template. Also add **D1: Edit** for the sign-in migrations. Limit it to your account.
2. **GitHub secrets.** In your fork: Settings, then Secrets and variables, then Actions, then **Secrets**:
   - `CLOUDFLARE_API_TOKEN` (from step 1) and `CLOUDFLARE_ACCOUNT_ID` (from `npx wrangler whoami`);
   - for the eval gate: `ANTHROPIC_API_KEY`, plus `STAGING_EVAL_EMAIL` and `STAGING_EVAL_PASSWORD` (a staging account with sales data, such as demo A).
3. **GitHub variables.** Same page, **Variables** tab: `STAGING_URL` and `PRODUCTION_URL`. Each is the Worker's origin, without `/mcp`.
4. **Manual approval.** Settings, then Environments, then New environment `production`, then **Required reviewers**: yourself. The production job waits for your click.

Without the Cloudflare secrets, only the test job runs.

## Versioning

Version numbers are `MAJOR.MINOR.PATCH`, and they appear in three places:
- `package.json` `version`;
- `SERVER_INFO.version` in `src/index.ts`, which clients see when they connect;
- a `CHANGELOG.md` entry.

How to bump:
- **MAJOR** (19.0.0) when a client must change something: a removed or renamed tool or argument, new permissions to approve.
- **MINOR** for new tools or arguments.
- **PATCH** for fixes and description changes.

Each Cloudflare upload is also tagged with the commit (`--tag <sha>`), so `yarn deployments` maps what's live back to the code.

## Release checklist

**Before**
- [ ] The change is in `CHANGELOG.md`, and the version is bumped in `package.json` and `src/index.ts`.
- [ ] **Neon migrations first, if any**, and only additive: new tables, new nullable columns, new grants. Never drop or rename in the same release as the code that stops using them. Run `yarn db:migrate:all:staging`, then (later, before production) `yarn db:migrate:all:production`. The old code keeps working on the new schema, so a rollback stays safe.
- [ ] Tests green in CI on the commit, cross-tenant suite included.

**Staging** (automatic on a push to main)
- [ ] Staging deployed. The gate passes: `yarn check:live <staging>` 10/10, and evals ≥ 90%.
- [ ] Cross-client plan (`TEST-PLAN.md`) on staging, at least the sections the change touches. All three clients for a MAJOR or MINOR release.

**Production** (approve the waiting job in GitHub, then Actions, then step-18 release)
- [ ] Canary: the new version takes **10%** of traffic, and the live checks run **pinned to the new version** through Cloudflare's version-override header.
- [ ] Promoted to 100% only if they pass. If anything fails, the job sends all traffic back to the previous version.
- [ ] **Watch for 15 minutes** (below), then mark the release done in `CHANGELOG.md`.

**From your machine instead of CI:**
1. `yarn deploy:staging`
2. `yarn check:live <staging>`
3. `yarn deploy`
4. `yarn check:live <production>`
5. `yarn deployments` (note the version)

## What to watch after a release (OBSERVABILITY.md)

| Where | Look for | Act if |
| --- | --- | --- |
| Logs, `message = "tool call"` | `errorType` starts with `exception:` | Any appear: roll back, then read the trace |
| Logs | `level = "warn"`/`"error"` rate vs before the release | Clearly higher |
| Logs | `errorType = forbidden` | A spike after a permissions change: clients must reconnect (say so in the changelog) |
| Traces | `tool …` span durations for the tools you changed | Slower than before |
| Metrics | Errors (5xx), p99 wall time | Up, compared with the hour before |
| Queues | DLQ backlog | Growing |
| `yarn deployments` | The version serving 100% | Not the one you released |

## Rollback

A Worker rollback is instant and changes only **code**. Data, secrets, KV, queues and Durable Object storage stay as they are, which is why migrations must stay additive.

| | Command |
| --- | --- |
| See versions | `yarn deployments` (production) or `yarn deployments:staging` |
| Roll back to the previous version | `yarn rollback -- --message "why"`. Add `--yes` to skip the prompt, or pass a version ID to pick one |
| Staging | `yarn rollback:staging` |
| During a canary | `npx wrangler versions deploy <old-version-id>@100 -y` |

After a rollback:
1. Run `yarn check:live <production>`.
2. Note it in `CHANGELOG.md`.
3. Fix forward on a new commit; don't re-deploy the bad version.

**Practice rollback** (step 18): see `NOTES.md`, "Practice rollback", for the record of one done end to end on production.
