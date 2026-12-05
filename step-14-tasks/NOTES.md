# Step 14 notes: Long-running work with Tasks

**Live MCP URL:** https://learn-mcp-step-14.mujtabamcp.workers.dev/mcp (deployed 3 December 2026; 51 live checks passed: see "Tested live")

Steps 7 to 13 still apply; see [TENANCY.md](TENANCY.md), which now lists the task methods.

## Client support (from the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix), 3 December 2026)

| Client | Tasks (`io.modelcontextprotocol/tasks`) |
| --- | --- |
| Claude (web), Claude Desktop, Claude Code | ✅ supported (generally available since 24 November 2026 for Pro, Max and Ultra; rolling out to Team and Enterprise) |
| ChatGPT | not listed as supported |
| MCP Inspector | not listed as supported |

Where a client doesn't declare Tasks, nothing breaks. `generate_sales_report` returns an ordinary result with the run ID, and the step 13 tools carry on: `get_report_status` to follow it, `confirm_report_size` for the size question, and `approve_report`.

## Three account limits reached (and what I did)

| Limit (free plans) | Where | What step 14 does |
| --- | --- | --- |
| 10 Hyperdrive configs | Cloudflare | As in steps 11 to 13, no Hyperdrive: the Worker connects to Neon's pooled endpoint with the strings as secrets |
| 10 D1 databases | Cloudflare | Steps 4 to 13 each have one. **Steps 14 to 21 share step 13's** (`learn-mcp-step-13-auth`), as you chose. Tokens stay bound to each step's own `/mcp` URL, and auth migrations from here on may only *add* tables or columns |
| 10 branches per Neon project | Neon | Steps 5 to 13 and the dev branch fill the first project. As you asked, a **new Neon project, `learn-mcp-steps-14-21`** (`icy-dust-70869712`, same region and Postgres 18), holds one branch per step from now on, starting with `step-14`. Its ID is in `.env` as `NEON_PROJECT_ID_PRODUCTION` |

## Tasks in plain words

- **A task handle instead of a result.** When a client declares the Tasks extension **on the request** (2026-07-28 capabilities are per request), `generate_sales_report` doesn't wait for the report. It answers at once with a handle: `resultType: "task"`, `taskId`, `status: "working"` and `pollIntervalMs: 3000`.
- **The client follows it** with `tasks/get` until the task is done: `working`, then `completed` with the report inlined as `result`. Along the way it may be `input_required`, carrying a question in `inputRequests` that the client answers with `tasks/update`. The client can stop it with `tasks/cancel`.
- **Each task is one Workflow run.** The task ID is the step 13 Workflow instance ID, so any copy of the stateless Worker can answer for it. The run's state lives in the company's `sales_reports` row and in the Workflow, never in memory.
- **No `tasks/list`.** The 2026-07-28 extension dropped it, so no caller can enumerate other people's tasks.

## How a report maps to a task

| `sales_reports.status` | Task status | What `tasks/get` carries |
| --- | --- | --- |
| `running` | `working` | `statusMessage`: "reading 2026-03 (3 of 12 months)" |
| `awaiting_input` | `input_required` | `inputRequests: { "confirm-size-<taskId>": elicitation/create form }` |
| `awaiting_approval`, `published`, `refused`, `expired` | `completed` | `result`: the CallToolResult (summary text and `structuredContent`) |
| `failed` | `completed`, with `result.isError: true` | The spec reserves `failed` for JSON-RPC errors; a step that ran out of retries is a tool-level error |
| `cancelled` | `cancelled` | `statusMessage`: why (declined, no answer, starter removed, `tasks/cancel`) |

The task is the **building** of the report, so it completes when the report is built. Approval and publishing are a separate business step: `approve_report`, then the Workflow's `publish`.

## The size question (input_required → tasks/update)

A report over more than one year (at most three) first asks before reading 24 or 36 months:
1. The Workflow sets the row to `awaiting_input`, then waits with `step.waitForEvent("size_confirmation", 1 day)`. The task shows `input_required` with an `elicitation/create` form: *"This sales report covers 2 years of orders (2025 to 2026, 24 months to read). Build it?"*
2. The client shows the form and sends the answer with `tasks/update`. The server accepts it **only from the user who started the task**: the company is the token's, and the user's membership is re-checked for that request. It then sends the event to the Workflow.
3. The Workflow **checks again** before carrying on: the answer's user must be the starter, who must still be a member. If they were removed while it waited, the task is cancelled with *"the person who started the report was removed from the company while it waited"*. "No", or no answer within a day, also cancels it with the reason.

For clients without Tasks, `confirm_report_size` sends the same answer with the same checks.

## Cancelling

`tasks/cancel` (by the starter, or an admin) **terminates the Workflow instance** and marks the report `cancelled`. A test checks the instance status is `terminated`. A report that's already built has completed, so cancelling it changes nothing, as the spec allows ("cooperative" cancellation).

## Tenant isolation

Every task method looks the task ID up in **the caller's company's table first** (RLS plus `org_id`), and only then touches the Workflow. Another company's task ID gets `-32602` "Failed to retrieve task: Task not found", word for word the same as an ID that never existed, from `tasks/get`, `tasks/update` and `tasks/cancel`. The task is unchanged. Task IDs carry 128 random bits, because the spec warns they can act as bearer tokens, but no lookup relies on that alone.

## One workaround: returning the handle (`src/tasks/handle.ts`)

The MCP SDK (2.4.0) validates every tool result as a plain `CallToolResult` and drops the Tasks-extension fields, and it has no supported way yet to return `resultType: "task"` from a tool. So `generate_sales_report` returns an ordinary result carrying the handle under a private `_meta` key, which survives validation. `replaceTaskHandles()` swaps it in at the HTTP edge, for both JSON and SSE responses. `tasks/get`, `tasks/update` and `tasks/cancel` are registered with the SDK's own `setRequestHandler`. Two SDK details I found by testing:
- the per-request client capabilities are in `mcpReq.envelope["io.modelcontextprotocol/clientCapabilities"]`;
- `tasks/update`'s `inputResponses` arrive in `mcpReq.inputResponses`.

When the SDK supports Tasks results, `handle.ts` can go.

## The TaskStatus widget

`ui://stockroom/task-status-v1.html` ([widgets/task-status/](widgets/task-status/)) is attached to `generate_sales_report`. It follows the run through `get_report_status`, via the host, every 3 seconds:
- a progress bar while the months are read;
- **Build it / Don't build** buttons when a multi-year report asks, through `confirm_report_size`, so only the starter's answer counts;
- then the finished report: revenue, orders, top products and customers.

## Tests (`test/tasks.test.ts`, 11)

- **Negotiation:** the server declares the extension. Without it, `generate_sales_report` returns an ordinary result, and `tasks/get` answers `-32021` (missing client capability).
- **A real one-year task:** the handle has the spec's shape and a 128-bit ID. `tasks/get` resolves at once (the task is durable before the handle is returned), then reaches `completed` with the 12-month report inlined.
- **The size question:**
  - a two-year task reaches `input_required` with the elicitation form, and declining cancels it;
  - a colleague's answer is refused, and the starter's "yes" lets it carry on;
  - a starter removed while it waited is refused, and the Workflow cancels the task with the reason;
  - the fallback tool works the same way;
  - more than three years is refused up front.
- **Cancelling and ownership:**
  - `tasks/cancel` terminates the Workflow instance;
  - another company's task ID is "not found" from all three methods, and nothing changes;
  - a member can't cancel someone else's task, and an admin can.

The tool-list test expects `generate_sales_report` and `confirm_report_size`.

## Branches

**Production:** the branch `step-14` (`br-dry-hall-be9wwtgf`, endpoint `ep-mute-smoke-bea70hp0`) in the new project `learn-mcp-steps-14-21`. It starts empty, and the deploy runs migrations 001 to 013 on it, including the demo data. **Development** still uses the shared dev branch in the first project, where migration 013 was applied first.

## Run, test and deploy (with yarn)

```bash
cd step-14-tasks
yarn install
cp .env.example .env
yarn db:migrate:all && yarn db:app-role && yarn db:migrate:local
yarn typecheck
yarn test
yarn dev

# production (step-14 branch in learn-mcp-steps-14-21; no Hyperdrive; step 13's D1):
npx wrangler queues create learn-mcp-step-14-order-imports
npx wrangler queues create learn-mcp-step-14-order-imports-dlq
yarn db:migrate:production && yarn db:app-role:production
yarn db:create-dedicated --binding HYPERDRIVE_ENTERPRISE_1 --production
yarn db:migrate:all:production
yarn db:migrate:remote          # step 13's D1: already up to date
yarn deploy --secrets-file <JSON: BETTER_AUTH_SECRET, APP_DATABASE_URL, APP_DATABASE_URL_ENTERPRISE_1>
```

## Try it

**In Claude (Tasks supported):**
1. "Generate our 2026 sales report." Claude starts a task and shows it running, with progress ("reading 2026-05 (5 of 12 months)"), then the finished report.
2. "Generate a report for 2025 to 2026." Claude asks you to confirm ("This sales report covers 2 years… Build it?"). Say yes, and it carries on.
3. Start another and ask Claude to stop it. The task becomes *cancelled*, and in the Cloudflare dashboard (**Workflows → learn-mcp-step-14-sales-report**) the instance shows **Terminated**.

**In ChatGPT (no Tasks yet):** the same requests work through the fallback. `generate_sales_report` returns a run ID, the TaskStatus widget follows it, and the size question appears as buttons in the widget, or through `confirm_report_size`.

**MCP Inspector:** it doesn't support Tasks, so call `generate_sales_report`, then `get_report_status` with the run ID. To see the raw task methods, send the JSON-RPC requests above with `"io.modelcontextprotocol/clientCapabilities": {"extensions": {"io.modelcontextprotocol/tasks": {}}}` in `_meta`, or run `yarn test test/tasks.test.ts`.

Screenshots: `claude.png` and `chatgpt.png`, showing a report task running and finishing (in ChatGPT, the fallback with the TaskStatus widget).

## One shared secret for the shared sign-in database

After the first deploy, sign-in failed. The live logs said *"Failed to decrypt private key. Make sure the secret currently in use is the same as the one used to encrypt the private key."* Better Auth stores its token-signing key in the sign-in database, encrypted with `BETTER_AUTH_SECRET`, and steps 13 and 14 had different random secrets for the one database they share. The fix (approved on 4 December 2026):
- **One secret** for every Worker on the step 13 sign-in database (steps 13+). It's kept in the repo's git-ignored `.env.shared-auth` and set on `learn-mcp-step-13` and `learn-mcp-step-14`. Later steps get the same one.
- **A new signing key.** The old one, encrypted with step 13's secret, was deleted from `learn-mcp-step-13-auth`, and Better Auth made a new one on first use. Anyone connected to step 13 had to reconnect once (only the demo accounts).

## Tested live (3–4 December 2026)

The new `step-14` branch was migrated from scratch (001 to 013, both databases) and seeded with the two demo companies, and the live server passed **51 of 51 checks**:
- **Tasks:**
  - `generate_sales_report` returned a real handle (`resultType: "task"`, a 128-bit `rpt_…` ID), and `tasks/get` followed it to `completed` with the 12-month report inlined.
  - The same call without the Tasks capability gave an ordinary result with the run ID.
  - A two-year report went to `input_required` with the elicitation form ("This sales report covers 2 years of orders (2025 to 2026, 24 months to read)…"). Declining through `tasks/update` cancelled it, with the reason.
  - `tasks/cancel` terminated another run.
- **Isolation:** company B got `-32602` "Failed to retrieve task: Task not found" for A's task, from `tasks/get` and `tasks/cancel`.
- **Earlier steps:** everything from steps 1 to 13 still passes: the plain report tools with approval and publish, queue imports, drafts, the rate limit, skills, widgets and search.

## Resources this step shares, and why (free-plan limits)

- **Sign-in database (D1).** The free plan allows 10 D1 databases, and steps 4 to 13 use all 10. So steps 14 to 21 share step 13's `learn-mcp-step-13-auth`, and with it `BETTER_AUTH_SECRET` (Better Auth encrypts its signing keys with it). The auth migrations stay additive so every sharing step keeps working. One account signs in to all of them, and a company has the same ID in each. Each step's business data still lives on its **own Neon branch**, so step N never reads step M's rows.
- **No Hyperdrive.** The account's free plan allows 10 Hyperdrive configs, and steps 6 to 10 use 9 of them. So from step 11 the Worker connects to Neon's pooled endpoint, with the connection strings as Worker secrets (`APP_DATABASE_URL`, `APP_DATABASE_URL_ENTERPRISE_1`) for the least-privileged `stockroom_app` role, in place of a Hyperdrive binding. Row-level security, `forTenant` and the tenant router are unchanged; what is lost is Hyperdrive's connection pooling at the edge, so each transaction opens a fresh connection (slower, not less safe).
- **KV (`CACHE`).** One namespace is shared by steps 11 to 20, not a new one per step. Keys start with the company (`org:<orgId>:settings`, `:placement`, `:plan`), and with the shared sign-in database (from step 14) a company has the same ID in each step. So a cached entry written by one step can be read by another until it expires (60 seconds for placement, a few minutes for settings). No other company's data can appear, but one step's settings can briefly show in another. This isn't forced by a free-plan limit, so it can be fixed with a namespace per step.
- **What the step owns:** its Worker, its Neon branch, its Durable Object classes, its queues and Workflow, and its rate-limit namespace.

The options for each limit are in [docs/costs-and-cleanup.md](../docs/costs-and-cleanup.md).
