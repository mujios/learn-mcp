# Step 19 notes: Generative UI, an intent-driven sales dashboard

**Live MCP URL:** https://learn-mcp-step-19.mujtabamcp.workers.dev/mcp

A manager asks "how did we do last quarter?" or "show me the sales forecast", and gets the right screen. There's no menu: the model chooses the panels and the period from the question, the server fills them with the company's live data, and one dashboard widget draws them, in Claude and in ChatGPT. Hosts without widgets get the same numbers as text.

**Setup:**
- Production only. Staging and the release pipeline are step 18's (`step-18-deploy-and-test/RELEASE.md`).
- Like steps 14 to 18: step 13's sign-in database; Neon branch `step-19` (from `step-18`) in the second project; no Hyperdrive.

## The design

**One tool, one widget, any combination.**
- **The tool.** `show_dashboard({ panels, period | from+to, title?, limit? })` takes 1 to 6 panel names from a catalogue of 14 and a period. It returns `{ title, period, currency, panels[] }`.
- **The widget.** The dashboard widget (`ui://stockroom/dashboard-v1.html`) draws any combination, in the order the model chose. Its period buttons re-run the tool with the same panels.

**The widget library.** The panels are built from six blocks in `widgets/shared/components.tsx`, with one prop style and the host's theme:

| Block | Used for |
| --- | --- |
| **KPI cards** | Numbers with their change on the period just before (the same number of days) |
| **Bar chart** | Rankings, months and the forecast. Projected bars are hatched, not only a different colour |
| **Table** | Typed columns: money, count, date, text |
| **Draft** | The user's draft order |
| **Imports** | The user's bulk imports |
| **Reports** | The company's report runs |

The sales chart widget now uses the same `BarChart`. The shapes live in `src/dashboard/types.ts`, imported by the server and the widget, so they can't drift apart.

**Data from every layer.** Neon for sales (through the named questions from step 5, never model-written SQL), the user's **Durable Object** for the draft, the **queue's** import records (the user's own), and the **Workflow's** report runs (the company's).

**Forecast.** A straight line through the complete months, carried three months forward:
- it leaves out the month in progress;
- it refuses with fewer than three months;
- it never goes below zero;
- it says so in the panel: "a guide, not a promise".

It is simple enough to explain to a shop owner.

### Ten intents and what they produce

| # | The user asks | Panels the model picks | Period | Sources |
| --- | --- | --- | --- | --- |
| 1 | How did we do last quarter? | kpis, revenue_trend, top_products | last_quarter | Neon |
| 2 | Show me the sales forecast for next quarter | forecast, kpis | last_12_months | Neon |
| 3 | Are we up or down on last month? | kpis | last_month | Neon |
| 4 | Who should I call this week? | lapsed_customers, top_customers | last_90_days | Neon |
| 5 | What isn't selling? | slow_movers, top_products | this_year | Neon |
| 6 | Where do our sales come from? | revenue_by_city, revenue_by_category | last_12_months | Neon |
| 7 | What's happening right now? | kpis, recent_orders, my_draft, my_imports, reports | this_month | Neon, Durable Object, queue records, Workflow records |
| 8 | Show my draft and how my imports went | my_draft, my_imports | (any) | Durable Object, queue records |
| 9 | Where are the year-end reports up to? | reports, revenue_trend | this_year | Workflow records, Neon |
| 10 | Do the monthly review for last month | kpis, revenue_trend, top_products, top_customers | from/to = that month | Neon; the **monthly-sales-review** skill (now 1.1.0) makes this one call |

Single views keep their own tools: "show me the latest orders" is still `list_orders` (the orders table), and "chart sales by product" is still `get_sales_summary` (the sales chart). The tool descriptions and server instructions say when to use which.

## Governance

- **Read-only.** `readOnlyHint`, scope `stockroom:read`, so a read-only connection can use it.
- **Company and user from the token only.** There's no company argument; an extra one is refused or ignored, and the answer stays the caller's.
- **One read-only transaction** through the tenant router for every Neon panel, under row-level security, with `org_id` in every statement.
- **The draft** comes from the object named from the verified company and user.
- **Logged and audited** like every tool (step 17's guard).
- **Inputs validated:** 1 to 6 known panels, a known period or both exact dates in order, three years at most.

## Tests: 313 passing

New in `test/dashboard.test.ts` (16 tests):
- **Periods:** last and this quarter, last month and year, January crossing into the previous year, and a comparison period of the same length.
  - **A real bug caught.** With a time of day in "today", "this month so far" counted a day too many. The fix makes every period whole days.
- **Forecast:** a straight line, the month in progress left out, three months minimum, never below zero, across a year end.
- **Over MCP:**
  - panels in the model's order;
  - KPIs and the monthly trend equal to a direct database sum;
  - the forecast marked as projected, with its note;
  - charts and tables at the requested size;
  - the draft from the Durable Object;
  - a read-only connection works;
  - bad input refused.
- **Isolation:**
  - **company B gets zeros and empty panels, never A's numbers or names**;
  - a colleague sees the company's KPIs but not your draft;
  - there's no way to name another company.
- **The eval set:** 20 prompts, each naming only real panels and periods.

Updated: the tool list (36 tools) and the widget list (five widgets, each self-contained under 600 KB; the dashboard is 456 KB).

## Live checks: 81/81, isolation 10/10 (4 Dec 2026)

Deployed as `learn-mcp-step-19`. The smoke script signs in two demo companies through OAuth and re-runs every live check from steps 4 to 16 (74). It adds 7 for the dashboard:
- `show_dashboard` is listed as read-only, with its widget;
- the widget is served as one self-contained file (456 KB);
- "how did we do last quarter" returns KPIs, trend and top products in that order (Q3 2026);
- the forecast projects 2026-12, 2027-01 and 2027-02;
- A's draft comes from the Durable Object;
- **B's dashboard never shows A's draft or imports**;
- a backwards period is refused with a fix.

`yarn check:live` (step 18's isolation gate) also passes 10/10 on step 19.

## Evals: 20 prompts

`evals/dashboard.json`, run with `yarn evals --set dashboard`. Each prompt gives the tool, the panels that must be among those chosen (any order, extras allowed) and the period where the question implies one. Two prompts check that single views still go to `list_orders` and `get_sales_summary`. Results go in `evals/results/dashboard-claude-api.md` after deploy. The manual pass in Claude and ChatGPT uses the same 20 prompts.

## Retrospective: where generative UI helps, and where a fixed UI is better

**Where it helped**
- **Questions that cross views.** "How did we do last quarter?" needs numbers, a trend and a ranking. One request produced one screen; a fixed app would need three pages and a date picker.
- **The model's choices matched the question.** "Who should I call?" got lapsed and top customers, and "what's happening right now?" pulled in the draft, imports and reports. Those are views a dashboard designer might not have put side by side.
- **Safe by construction.** The model chooses only from a reviewed catalogue of panels and fixed SQL. It never writes SQL or HTML, so the screen is as safe as any single tool.

**Where a fixed UI is better**
- **The same check every day.** A manager who opens the same KPIs each morning is better served by a pinned, fixed view. Choosing it again each time adds variation and latency, which the period buttons only partly fix.
- **Precise, repeatable comparisons.** The comparison period is "the same number of days before", which is close to the previous calendar month but not equal. An accountant wants exact definitions, and a fixed report states them once.
- **Data entry.** Placing an order stays a form (`open_order_form`) with a Place order button. A generated screen should show data, not take actions.
- **Discoverability.** Users don't know a "forecast" panel exists unless they ask. A fixed menu shows what's possible. The server instructions and the skill's examples help, but don't replace that.

**What I'd change next:** saved dashboards per user, kept in their Durable Object ("my Monday view"), so a good generated screen can become a fixed one with one sentence.

## Run, test and deploy (with yarn)

```bash
cd step-19-generative-ui-dashboard
yarn install
TEST_DATABASE_URL=postgresql://admin:...@localhost:55432/postgres yarn db:setup:test
yarn build:widgets && yarn typecheck && yarn test

# production (step-19 branch; step 13's D1 and its shared secret):
npx wrangler queues create learn-mcp-step-19-order-imports    # and -dlq, -events
yarn db:migrate:all:production && yarn db:app-role:production
yarn db:create-dedicated --binding HYPERDRIVE_ENTERPRISE_1 --production
yarn deploy --secrets-file <JSON: BETTER_AUTH_SECRET (shared), CONFIRMATION_KEY, APP_DATABASE_URL, APP_DATABASE_URL_ENTERPRISE_1>
yarn check:live https://learn-mcp-step-19.mujtabamcp.workers.dev
yarn evals --set dashboard
```

## Screenshots (after deploy)

`claude.png` and `chatgpt.png`: two different intents producing two different dashboards in each. For example, "How did we do last quarter?" (KPIs, trend, top products) and "Show me the sales forecast" (the forecast chart with hatched projected months).

## Resources this step shares, and why (free-plan limits)

- **Sign-in database (D1).** The free plan allows 10 D1 databases, and steps 4 to 13 use all 10. So steps 14 to 21 share step 13's `learn-mcp-step-13-auth`, and with it `BETTER_AUTH_SECRET` (Better Auth encrypts its signing keys with it). The auth migrations stay additive so every sharing step keeps working. One account signs in to all of them, and a company has the same ID in each. Each step's business data still lives on its **own Neon branch**, so step N never reads step M's rows.
- **No Hyperdrive.** The account's free plan allows 10 Hyperdrive configs, and steps 6 to 10 use 9 of them. So from step 11 the Worker connects to Neon's pooled endpoint, with the connection strings as Worker secrets (`APP_DATABASE_URL`, `APP_DATABASE_URL_ENTERPRISE_1`) for the least-privileged `stockroom_app` role, in place of a Hyperdrive binding. Row-level security, `forTenant` and the tenant router are unchanged; what is lost is Hyperdrive's connection pooling at the edge, so each transaction opens a fresh connection (slower, not less safe).
- **KV (`CACHE`).** One namespace is shared by steps 11 to 20, not a new one per step. Keys start with the company (`org:<orgId>:settings`, `:placement`, `:plan`), and with the shared sign-in database (from step 14) a company has the same ID in each step. So a cached entry written by one step can be read by another until it expires (60 seconds for placement, a few minutes for settings). No other company's data can appear, but one step's settings can briefly show in another. This isn't forced by a free-plan limit, so it can be fixed with a namespace per step.
- **What the step owns:** its Worker, its Neon branch, its Durable Object classes, its queues and Workflow, and its rate-limit namespace.

The options for each limit are in [docs/costs-and-cleanup.md](../docs/costs-and-cleanup.md).
