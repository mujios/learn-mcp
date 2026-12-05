# ARCHITECTURE.md: the boundaries of the Stockroom sales assistant (step 20)

When a coding agent writes most of the code, nobody reads every line. So the shape of the server is governed instead: a few boundaries that every change must keep, checked by a script that CI runs on every push (book lesson 15.10, "architecture is the control"). Run it with `yarn check:architecture`. It prints PASS or FAIL per rule, names the offending lines, and exits 1 on any failure.

**Don't change a rule and the code that breaks it in the same commit.** A rule changes only with a reason written here first.

## The layers

```
request ─▶ src/index.ts ─▶ auth (src/auth) ─▶ tenant context (src/tenant/resolve.ts)
                                                     │
                     guard (src/security/guard.ts): scope, role, rate limit, plan, audit, log, span
                                                     │
                     tools (src/tools/*)  ── domain queries (src/sales, src/search, …)
                                                     │
                     tenant router (src/tenant/router.ts) ─▶ forTenant (src/db/tenant.ts) ─▶ pg (src/db/postgres.ts)
```

Tools receive a `TenantContext` and a `TenantDatabase`. They never see a connection string, a company ID from input, or the driver.

## The rules (`scripts/check-architecture.sh`)

| # | Rule | Why |
| --- | --- | --- |
| 1 | Only `src/db/postgres.ts` imports the database driver (`pg`) | One place decides how connections are opened and closed, so no code can reach Postgres around the tenant layer |
| 2 | Only `src/db/tenant.ts` sets `app.tenant_id` (`set_config`) | The company is set once per transaction through one helper. A second place that sets it could set the wrong company, or set it outside a transaction |
| 3 | Only `src/db/` opens transactions. Exception: `src/billing/webhook.ts` | A transaction outside the tenant layer would run with no company set. The Stripe webhook is the one caller with no company yet: it uses only the two definer lookups, then writes through `forTenant` |
| 4 | No tool input schema takes a company or user ID (`org_id`, `orgId`, `user_id`, `userId`, `tenant_id`, `company_id`) | The company and the person come only from the verified token. An input field would let a model or an attacker name another company |
| 5 | Durable Objects are named only through `tenantObjectName` / `companyObjectName` | Object names start with the company (`org:<orgId>:user:<userId>`), so no input can choose another company's object |
| 6 | Only `src/security/redact.ts` writes to the console | Every log line passes through `redact()`, so a connection string, token or webhook secret can't reach the logs |
| 7 | Widgets import only types from `src/` (`import type … src/ui/types`) | A widget runs in the user's browser inside the host. No server code, secret or query may be bundled into it |
| 8 | No `McpAgent`, no `@modelcontextprotocol/sdk` (SDK v1), no `window.openai` | The bootcamp's stack: stateless `createMcpHandler` with SDK v2, and only standard MCP Apps APIs so the same widgets work in Claude and ChatGPT |

The check reads code lines only (comment lines are skipped). Each rule was tested by planting a violation in a throwaway file and seeing it fail.
