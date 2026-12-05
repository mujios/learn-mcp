# Step 17 notes: Testing, evals and observability

**Live MCP URL:** https://learn-mcp-step-17.mujtabamcp.workers.dev/mcp

Step 17 adds no new tools; it adds the ways of knowing the server works:
- tests that run in CI on every push, against a database set up like Neon;
- an eval set that checks the model picks the right tool;
- logs and traces that say what happened in production.

As in steps 14 to 16:
- the Worker connects to Neon without Hyperdrive;
- it shares step 13's sign-in database and its `BETTER_AUTH_SECRET`;
- its production branch, `step-17`, lives in the second Neon project.

## The test plan: what each kind of check catches

| Kind | Where | Catches | Can't catch |
| --- | --- | --- | --- |
| **Unit tests** | Pure functions: tenant keys, argument hashing, redaction, untrusted quoting, error types, spans | A helper that breaks on an edge case, fast, with no network | Anything about how the pieces fit together |
| **Integration tests over MCP** | `test/*.test.ts`. They call the Worker in the Workers runtime the way a client does: real OAuth tokens, real Durable Objects, Queues and Workflows, real Postgres under row-level security | Wrong results, missing checks (role, scope, confirmation), broken background work, widgets that don't load | Whether a **model** chooses the tool |
| **Isolation tests** | `tests/tenancy/` and the step 6 data matrix | Any path where company B sees or changes company A's data: tools, resources, skills, queues, Workflows, tasks, events | |
| **Evals** | `evals/` | A tool the model stops choosing after a description change; overlapping tools; wrong arguments | Code bugs (the tests do that) |
| **Observability** | Logs, traces, metrics, audit | What actually happened in production, which no test predicted | |

## What changed

| Area | Before (step 16) | Now |
| --- | --- | --- |
| Test database | Your Neon dev branch only | Also **any local Postgres**: `yarn db:setup:test` builds fresh databases each run, with Neon's roles. These are `neondb_owner` (no superuser, but BYPASSRLS), `stockroom_app` under forced row-level security, and a second database for the enterprise tier. CI uses the same script |
| Test hygiene | The Worker under test could read `.env` | Never. `test/no-dotenv.ts` turns Wrangler's `.env` loading off before the plugin loads, Vite reads `.env` files from `test/`, and Workers AI isn't a remote binding in tests. The tests get only the bindings `vitest.config.ts` sets, so a run is the same on every machine and in CI |
| Security tests | Their setup orders went through `create_order` | Setup orders are written with the same `createOrder` straight to the database. Against a fast database a dozen setup calls hit the real 20-writes-a-minute limit. `create_order` with an injected note still goes through the tool. The R3 tests act as their own admin |
| CI | Steps 8 and 9 only | `.github/workflows/step-17-tests.yml` runs on every push to this step: type-check, test databases, all 296 tests, then the cross-tenant suite on its own. No secrets and no Cloudflare account |
| Logs | Audit line on success | **One structured line per tool call** from the guard: tool, `orgId`, `userId`, `requestId`, `durationMs`, `outcome` and `errorType` (`forbidden`, `rate_limited`, `refused`, `tool_error`, `exception:<Class>`). It's written even if the call throws, and never with arguments or results |
| Traces | Off | Workers Logs and traces on (`wrangler.jsonc`). Custom spans (`src/observability/trace.ts`) cover each tool call, each Postgres transaction (which database, which company), each queue send and each Workflow create, status, event or terminate |
| Evals | Retrieval only (step 8) | `evals/tool-selection.json`: 30 requests, run by `yarn evals` through the Claude API's MCP connector, signed in read-only. Plus `evals/manual-pass.md` for claude.ai, Claude Desktop and ChatGPT |
| Types | The database secrets were typed only when `.env` named them | `src/secrets.d.ts` adds them to the global `Env`, so `yarn typecheck` passes with or without a local `.env` (as in CI) |

## Tests: 296 passing

`yarn test` runs 296 tests in 17 files, in the Workers runtime. The new `test/observability.test.ts` (7 tests) proves:
- exactly one log line per call;
- the line's fields;
- no arguments, emails, notes or tokens in any line;
- `forbidden` and `tool_error` are named correctly;
- spans return results and re-throw errors unchanged.

**On this Windows machine** the Workers test runner sometimes fails to start ("failed to find the runner"), with any step, so the suite was run in Linux in Docker: the same commands as CI, against a `pgvector/pgvector:pg17` container. Result: **296/296**.

```bash
docker run -d --name stockroom-test -e POSTGRES_USER=admin -e POSTGRES_PASSWORD=local-only-admin-password \
  -p 55432:5432 pgvector/pgvector:pg17
TEST_DATABASE_URL=postgresql://admin:local-only-admin-password@localhost:55432/postgres yarn db:setup:test
yarn test
```

## Live checks: 74/74 passing (4 Dec 2026)

The smoke script connects two demo companies to the deployed server through the real OAuth flow and re-runs every live check from steps 4 to 16 against step 17. These include sign-in, isolation, drafts and the rate limit, imports, reports, tasks, events, typed confirmations, the injected note and the audit log: **74/74**. Neon: production branch `step-17` (migrations up to date). Queues: `learn-mcp-step-17-*`.

## Evals

See [evals/README.md](evals/README.md).

**Automated results (6 December 2026):** **28 of 30** (93%, above the 90% bar). They ran through the Claude API's MCP connector (`claude-opus-5-5`), signed in read-only to the live server as demo company A. The full table is in `evals/results/claude-api.md`. The two misses are recorded as they happened, and no case was changed after the run:
- `browse-03` ("List the orders that had basmati rice in them"): the right tool, `list_orders`, with `product: "basmati"`. The case expected the word "rice". The model's filter is arguably the more precise one, so the case is too strict.
- `audit-01` ("Show me who has deleted orders recently"): the right tool, `list_audit_log`, but with `tool: "stockroom_delete_order"` where the log stores `delete_order`. This is a real finding. The fix is to say in the `tool` argument's description that it takes the bare tool name (for example `delete_order`).

**Manual pass** (by hand, in claude.ai, Claude Desktop and ChatGPT): _(to do: `evals/manual-pass.md`)_

## Observability

See **[OBSERVABILITY.md](OBSERVABILITY.md)**: what each log field means, the spans, the metrics, the audit log, and a runbook from symptom to where to look.

## Run, test and deploy (with yarn)

```bash
cd step-17-testing-and-observability
yarn install
yarn db:setup:test        # with TEST_DATABASE_URL pointing at a local Postgres (above)
yarn build:widgets
yarn typecheck
yarn test

# production (step-17 branch; no Hyperdrive; step 13's D1 and its shared secret):
npx wrangler queues create learn-mcp-step-17-order-imports
npx wrangler queues create learn-mcp-step-17-order-imports-dlq
npx wrangler queues create learn-mcp-step-17-events
yarn db:migrate:production && yarn db:app-role:production
yarn db:create-dedicated --binding HYPERDRIVE_ENTERPRISE_1 --production
yarn db:migrate:all:production
yarn deploy --secrets-file <JSON: BETTER_AUTH_SECRET (shared), CONFIRMATION_KEY, APP_DATABASE_URL, APP_DATABASE_URL_ENTERPRISE_1>
yarn evals                # after deploy: needs ANTHROPIC_API_KEY and the EVAL_* lines in .env
```

## Screenshots (after deploy)

- `claude.png`: a few tool calls in Claude, plus the trace of one of them (Observability, then Traces, a `tool …` span with its `postgres transaction` children).
- `chatgpt.png`: the same in ChatGPT, plus the passing CI run and `evals/results/claude-api.md`.

## Resources this step shares, and why (free-plan limits)

- **Sign-in database (D1).** The free plan allows 10 D1 databases, and steps 4 to 13 use all 10. So steps 14 to 21 share step 13's `learn-mcp-step-13-auth`, and with it `BETTER_AUTH_SECRET` (Better Auth encrypts its signing keys with it). The auth migrations stay additive so every sharing step keeps working. One account signs in to all of them, and a company has the same ID in each. Each step's business data still lives on its **own Neon branch**, so step N never reads step M's rows.
- **No Hyperdrive.** The account's free plan allows 10 Hyperdrive configs, and steps 6 to 10 use 9 of them. So from step 11 the Worker connects to Neon's pooled endpoint, with the connection strings as Worker secrets (`APP_DATABASE_URL`, `APP_DATABASE_URL_ENTERPRISE_1`) for the least-privileged `stockroom_app` role, in place of a Hyperdrive binding. Row-level security, `forTenant` and the tenant router are unchanged; what is lost is Hyperdrive's connection pooling at the edge, so each transaction opens a fresh connection (slower, not less safe).
- **KV (`CACHE`).** One namespace is shared by steps 11 to 20, not a new one per step. Keys start with the company (`org:<orgId>:settings`, `:placement`, `:plan`), and with the shared sign-in database (from step 14) a company has the same ID in each step. So a cached entry written by one step can be read by another until it expires (60 seconds for placement, a few minutes for settings). No other company's data can appear, but one step's settings can briefly show in another. This isn't forced by a free-plan limit, so it can be fixed with a namespace per step.
- **What the step owns:** its Worker, its Neon branch, its Durable Object classes, its queues and Workflow, and its rate-limit namespace.

The options for each limit are in [docs/costs-and-cleanup.md](../docs/costs-and-cleanup.md).
