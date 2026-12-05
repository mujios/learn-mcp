# Releasing Stockroom Lettings: environments, pipeline, checklist and rollback

The release process is step 18's, applied to the new product. This page records what is different for the capstone. Step 18's [RELEASE.md](../step-18-deploy-and-test/RELEASE.md) has the full walkthrough, including the canary and the practice rollback.

## The three environments

Nothing is shared between staging and production: not the sign-in database, the business data, the cache, the queues, the Workflow, the rate-limit counters or the secrets.

| | **dev** | **staging** | **production** |
| --- | --- | --- | --- |
| Runs | `yarn dev` on your machine | `learn-mcp-step-21-staging` | `learn-mcp-step-21` |
| URL | http://localhost:8787/mcp | https://learn-mcp-step-21-staging.mujtabamcp.workers.dev/mcp | https://learn-mcp-step-21.mujtabamcp.workers.dev/mcp |
| Wrangler config | top level, local | `env.staging` | top level |
| Sign-in (D1) | local file | `learn-mcp-step-12-auth` (shared with step 12 and step 18's staging) | `learn-mcp-step-13-auth` (shared with steps 13 to 20; the free plan's 10 D1 databases are all used) |
| Business data (Neon) | a local Postgres for tests (`yarn db:setup:test`), or the dev branch | branch `staging` of the capstone's own Neon project, migrated from scratch | branch `production` of the capstone's own Neon project. A new project, because the earlier steps' projects are at the free plan's 10-branch limit, and a new product deserves a clean one anyway |
| Cache (KV) | local | its own namespace | `CACHE` |
| Queues | local | `learn-mcp-step-21-staging-bank-imports` (+ `-dlq`), `-events` | `learn-mcp-step-21-bank-imports` (+ `-dlq`), `learn-mcp-step-21-events` |
| Workflow | local | `learn-mcp-step-21-staging-rent-reminders` | `learn-mcp-step-21-rent-reminders` |
| Rate limit | local | namespace 1121 | namespace 1021 |
| Stripe (test mode) | none (the tests answer Stripe) | the same test account, its own webhook endpoint | test account; webhook to `/billing/stripe/webhook` |

**Secrets** (never committed; `npx wrangler secret put NAME`, plus `--env staging` for staging): `BETTER_AUTH_SECRET`, `CONFIRMATION_KEY`, `APP_DATABASE_URL`, `APP_DATABASE_URL_ENTERPRISE_1`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`.

## First deploy of a new environment

1. Create the Neon branch, then `yarn db:app-role:production` (or `:staging`), then `yarn db:migrate:all:production` (or `:staging`).
2. Create the queues: `npx wrangler queues create learn-mcp-step-21-bank-imports`, then the same for `-bank-imports-dlq` and `-events`. For staging, use the `-staging-` names.
3. Set the secrets above, then `yarn deploy` (or `yarn deploy:staging`).
4. `yarn stripe:setup --webhook <url>/billing/stripe/webhook` creates the Growth and Agency prices and the webhook.
5. Sign up the demo companies on `/sign-in`, then `yarn db:seed:production --email <admin email>` for each.
6. `yarn check:live <url>` and the cross-client test plan.

## Pipeline

`.github/workflows/step-21-tests.yml` runs on every push that touches this step: type-check, then the architecture rules, then all 222 tests, then the cross-tenant suite on its own. No secrets are needed: Postgres runs in the job, and Stripe is answered by the tests. Deploys are by hand, as above. Step 18's workflow shows the full staging, gate, canary and promote pipeline. To use it here, copy it and change the folder and Worker names.

## Versioning

`1.0.0` is the first release of the new product: `package.json`, `SERVER_INFO.version` in `src/index.ts`, and `CHANGELOG.md`. MAJOR when a client must change something (a renamed tool, new permissions); MINOR for new tools; PATCH for fixes and description changes.

## Release checklist

**Before**
- [ ] `CHANGELOG.md` updated, version bumped in both places.
- [ ] Neon migrations first, additive only: `yarn db:migrate:all:staging`, then `:production`. The old code must keep working on the new schema, so a rollback stays safe.
- [ ] CI green on the commit, cross-tenant suite included.

**Staging**
- [ ] `yarn deploy:staging`, then `yarn check:live <staging url>` passes.
- [ ] Evals ≥ 90% (`yarn evals`, with `EVAL_SERVER_URL` pointing at staging), and the cross-client manual pass (`evals/manual-pass.md`) for what changed.

**Production**
- [ ] `npx wrangler versions upload`, then `npx wrangler versions deploy <new>@10 <old>@90`, then the live checks pinned to the new version (`WORKERS_VERSION_OVERRIDE`), then promote to 100%.
- [ ] Watch the logs for 15 minutes (`OBSERVABILITY.md`), filtering on `errorType` starting with `exception:`.

## Rollback

`yarn deployments` lists the versions. `yarn rollback <version-id>` sends all traffic back to the previous one at once. Because migrations are additive, no database step is needed. A rent reminder run that started on the new version resumes on the old one: its steps are saved in the Workflow, not in the code version.
