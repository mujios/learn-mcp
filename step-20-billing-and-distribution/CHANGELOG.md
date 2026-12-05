# Changelog

Stockroom sales server. Versions follow `MAJOR.MINOR.PATCH`; see RELEASE.md.

## 20.0.0 (step 20)

- Plans: Free, Pro ($29) and Business ($99) a month, in Neon, with monthly limits on tool calls, heavy jobs (a report year or an import) and members.
- Every tool call is checked against the company's plan in its usage Durable Object (org:<orgId>). Over the limit there's a clear message, the reset date and an upgrade path; `get_my_plan` and `upgrade_plan` always work.
- `get_my_plan` (and its widget) and `upgrade_plan` (admins: Stripe Checkout through URL-mode elicitation, with a link as the fallback).
- The Stripe webhook is the only way a plan changes. It checks signatures, applies each event once and in order, and finds the company only from the server's own checkout record.
- Reports and imports confirm a large share of the month's heavy jobs first. A cancellation stops queued work at its next run-time check.
- Public pages: `/pricing`, `/privacy`, `/terms`. DISTRIBUTION.md.
- New tools: reconnect to see them. **Stripe runs in test mode only.**

## 19.0.0 (step 19)

- `show_dashboard`: generative UI. The model picks panels (14 to choose from) and a period from the user's question; the server fills them with the company's live data, the user's draft (Durable Object), their imports (queue) and the company's report runs (Workflow); the new dashboard widget draws them.
- A widget library shared by the widgets: KPI cards, bar chart (with projected bars), table, draft, imports, reports.
- A straight-line sales forecast panel, with at least three complete months and an honest note.
- monthly-sales-review skill uses the dashboard.
- New tool: clients see it after reconnecting or refreshing the tool list; nothing else changes.

## 18.0.1 (step 18, practice release)

- No behaviour change: the version only. Released as a canary to practise the release and a rollback (NOTES.md, "Practice rollback").

## 18.0.0 (step 18)

- Staging and production environments, each with its own sign-in database, Neon branch, cache, queues, Workflow, rate limit and secrets.
- Release pipeline:
  - tests on every push;
  - automatic staging deploy;
  - a gate on live isolation and evals;
  - an approved production canary (10%, checks pinned to the new version, then 100%) with automatic rollback.
- `yarn check:live`: the live tenant-isolation check.
- `yarn evals` shares the OAuth client with it.
- Database scripts take `--staging` as well as `--production`.
- No tool changes. Clients see version 18.0.0; nothing to reconnect.

## 17 (step 17; the server still reported 16.0.0)

- CI on every push.
- Tool-selection evals.
- One structured log line per tool call, custom trace spans, Workers Logs and traces.

## 16.0.0 (step 16)

- Permissions (scopes) and typed confirmations for destructive tools.
- Untrusted data shown as quoted text.
- An audit log, and a per-user request limit.
- **Clients must reconnect** to approve the new permissions.
