# Step 11 notes: Per-user state with Durable Objects

**Live MCP URL:** https://learn-mcp-step-11.mujtabamcp.workers.dev/mcp (deployed 3 December 2026; 32 live checks passed: see "Tested live")

Steps 7 to 10 still apply (tenant context, search, widgets, skills); see [TENANCY.md](TENANCY.md), which now lists the Durable Object.

## Durable Objects in plain words

- **One named object, one place.** `env.USER_STATE.getByName("org:A:user:42")` always reaches the same single object, wherever the request comes from, and that object handles its requests one at a time. So reads and writes for one name are **strongly consistent**: two calls can't both read a stale count.
- **Its own storage.** Each object has a private SQLite database (`new_sqlite_classes` in the wrangler migration), used here through the synchronous key-value API `ctx.storage.kv`.
- **Idle objects cost nothing.** When no requests arrive, Cloudflare evicts the object from memory after a short while. Its storage stays. The next request, or an **alarm** it set for itself, wakes it up again with its data.
- **Not the old McpAgent.** `McpAgent` kept one Durable Object per MCP *session* and served MCP from it. Here `/mcp` stays stateless (`createMcpHandler`, a new `McpServer` per request), and the object belongs to the **user in a company**, not to a connection. So a draft survives a new chat, a reconnect or a different client (Claude today, ChatGPT tomorrow).

## What I built

| Piece | Where | What it does |
| --- | --- | --- |
| `UserState` Durable Object | [src/state/user-state.ts](src/state/user-state.ts) | `getDraft`, `updateDraft` (merges quantities, at most 20 products and 10,000 per line, all or nothing), `clearDraft(expectedVersion?)`, `alarm()`, `hit()` (rate limit) |
| Binding and migration | [wrangler.jsonc](wrangler.jsonc) | `USER_STATE` → `UserState`, migration `v1` with `new_sqlite_classes`. The class is exported from [src/index.ts](src/index.ts), so it lives in the same Worker as `/mcp` |
| Naming and the rate limit | [src/state/access.ts](src/state/access.ts) | `userStateFor(env, ctx)` names the object with step 7's `tenantObjectName`: `org:<orgId>:user:<userId>`. `limitWriteTools` wraps tool registration, so **every tool not marked read-only** checks the limit first |
| Draft tools | [src/tools/drafts.ts](src/tools/drafts.ts) | `add_to_draft`, `view_draft` (read-only, priced from today's catalog), `clear_draft` (destructive), `submit_draft` (places it through the existing `createOrder`) |

## Decisions

- **The name comes only from the verified token.** The company and user come from step 7's tenant context, so a tool argument can't choose an object. If a name could come from input, anyone could open anyone's draft. The **company is in the name**, so the same person in two companies has two drafts: what you start for Lahore Mart in one company never turns up in the other. Tested with one user ID connected to two companies, and with `org_id` and `user_id` smuggled into the arguments.
- **Product and customer names are checked before anything is saved.** `add_to_draft` matches every name against the company's catalog (Neon, under RLS) and stores the catalog's exact spelling, so the draft never holds an unknown product. An unknown name changes nothing and says which one.
- **`submit_draft` clears only what it ordered.** It reads the draft and its `version`, creates the order in Neon in one transaction (`createOrder`, as `create_order` does), and only then calls `clearDraft(version)`. If a line was added while the order was being saved, the draft is kept and the result says so. If the order fails (say a product was removed from the catalog since), nothing is ordered and the draft stays to be fixed. Calling `submit_draft` twice can't place two orders: the second call finds an empty draft.
- **The rate limit is a sliding window per user:** at most **20 write-tool calls in any 60 seconds**. The object keeps the times of the allowed calls, so it's exact, not "about 20". When it's reached, the tool returns a recoverable error, *"Rate limit: … Wait N second(s), then try again"*, and nothing runs. Reads are never limited. Other users have their own windows, so one customer's script can't block anyone else.
- **Every write tool is limited, by construction.** The check wraps `server.registerTool` for any tool without `readOnlyHint: true`, so it covers `create_order`, the draft tools, settings, invitations, policy documents, the playbook and any write tool added later.
- **The alarm.** Each draft change moves the object's single alarm to 24 hours later. When it fires, it clears the draft if it really is 24 hours old, and re-arms if the draft changed since (an alarm can fire late). `clearDraft` deletes the alarm.
- **What doesn't go in a Durable Object:** orders (Neon, the system of record), company settings (Neon + KV), skills and policies (Neon). The object holds only small per-user state that must be exact *now*.

## Tests (`test/drafts.test.ts`, 14)

- **The object:** quantities merge and the version goes up; a change that breaks a limit leaves the draft as it was; `clearDraft` with a stale version keeps the draft.
- **The alarm:** set 24 hours ahead; it clears a 25-hour-old draft (`runDurableObjectAlarm`) and re-arms for a recent one.
- **The sliding window:** 3 allowed, the 4th refused with a retry time.
- **Names:** `tenantObjectName` differs per company and refuses an ID containing `:user:`.
- **Over MCP:** build a draft over three calls (with a different case in the email and product name), view it priced, submit it, find the order with `get_order`, and see the draft empty. Unknown products and customers change nothing. An empty draft, or one with no customer, can't be submitted. Annotations are right.
- **Tenant isolation:** the same user ID in two companies has two drafts, and IDs smuggled into arguments are ignored.
- **Rate limit:** 20 writes pass and the 21st is refused with "Wait N second(s)". Another write tool (`update_company_settings`) is refused too, while reads still work and another user is unaffected.

The tool-list test now expects the four draft tools.

## No Hyperdrive from this step (a change from the bootcamp's stack)

Deploying step 11 hit Cloudflare's limit: **this account's free plan allows 10 Hyperdrive configs**, and steps 6 to 10 use 9 of them (one shared plus one enterprise config for each of steps 7 to 10). Rather than pay for Workers Paid, or delete the configs of steps still being graded, from step 11 the Worker connects to Neon **directly**:

- The router ([src/tenant/router.ts](src/tenant/router.ts)) maps each database name to a **Worker secret** holding `stockroom_app`'s connection string: `APP_DATABASE_URL` (shared) and `APP_DATABASE_URL_ENTERPRISE_1` (the dedicated database). The names `HYPERDRIVE` and `HYPERDRIVE_ENTERPRISE_1` stay as identifiers, because the `tenants` directory stores them.
- In production those strings point at **Neon's pooled endpoint** (`ep-…-pooler`), which keeps warm connections to Postgres as Hyperdrive did. It pools per transaction, which suits `forTenant`: the company is set with `set_config(…, true)` inside each transaction, never per session.
- **What's lost:** Hyperdrive's edge connection setup, so each request pays a little more for TLS to Neon. **What isn't lost:** least privilege (still `stockroom_app`, no `BYPASSRLS`), forced RLS, one company per transaction, and no query cache that could mix companies (there's no cache at all now).
- **Locally nothing changes.** `yarn dev` reads the two names from `.env`, which `yarn db:app-role` and `yarn db:create-dedicated` now fill in, and `yarn test` sets them in [vitest.config.ts](vitest.config.ts).

## Branches

**Production:** the Neon branch `step-11` (`br-bitter-rain-bd90mpvr`, endpoint `ep-cold-poetry-bdsle24s`), made from `step-10` on 3 December 2026 through the Neon API. **Development** (`yarn dev`, `yarn test`) uses the shared dev branch, as in steps 5 to 10. Step 11 adds no Neon migration: Durable Object storage lives with each object, not in Postgres.

## Run, test and deploy (with yarn)

```bash
cd step-11-durable-objects
yarn install
cp .env.example .env
yarn db:migrate:all && yarn db:app-role && yarn db:migrate:local
yarn typecheck
yarn test
yarn dev

# production (for the step-11 branch; no Hyperdrive):
yarn db:migrate:all:production && yarn db:app-role:production
yarn db:create-dedicated --binding HYPERDRIVE_ENTERPRISE_1 --production
yarn db:migrate:remote
# secrets: BETTER_AUTH_SECRET, plus APP_DATABASE_URL and APP_DATABASE_URL_ENTERPRISE_1
# (the two APP_DATABASE_URL_PRODUCTION* strings from .env, with "-pooler" after the endpoint ID)
yarn deploy --secrets-file <a JSON file with those three>   # the DO migration runs with the deploy
yarn db:seed:production --email you@example.com
```

## Try it in Claude and ChatGPT

Sign in as Demo A (`stockroom-demo-a@example.com`, password in the repo's `.env.test-accounts`):
1. "Start an order for Lahore Mart." Then, in later messages: "Add 4 bags of basmati rice." "And 10 green tea." "Actually make the rice 5."
2. "What's in my draft?" You see the draft with prices and the total.
3. Open a **new chat** and ask "What's in my draft?" again. It's still there, because the draft belongs to you, not to the chat.
4. "Place it." The model shows the draft and asks; say yes. You get an order reference, and "show me order SO-…" finds it.
5. **Rate limit:** "Clear my draft 25 times in a row." After 20, the tool answers "Rate limit: … Wait N second(s)". Reads ("what's in my draft?") still work.

**In the Cloudflare dashboard:** **Workers & Pages → learn-mcp-step-11 → Durable Objects** (or **Storage & databases → Durable Objects**) shows the `UserState` namespace and its objects. Each object's name is the hashed ID of `org:<orgId>:user:<userId>`.

Screenshots: `claude.png` and `chatgpt.png`, showing a draft built over several messages and submitted, plus the rate-limit error.

## Tested live (3 December 2026)

After deploying, two demo accounts (Karachi Wholesale and Lahore Retail; sign-ins in the repo's git-ignored `.env.test-accounts`) connected through the real OAuth flow, were seeded, and the live server passed **32 of 32 checks**:
- **Setup:** 401 without a token; the tools list; every read-only tool.
- **Earlier steps still work:** policy search per company, product search, widgets, skills and playbooks.
- **Step 11:** a draft built over three calls (rice 5, tea 10, Lahore Mart), then submitted as order `SO-20261203-1F4A6Z`, which is found in Neon. B's draft is separate, and B can't see A's order. The rate limit refused exactly the 21st write in a minute, while reads still worked and another user was unaffected.

## Resources this step shares, and why (free-plan limits)

- **No Hyperdrive.** The account's free plan allows 10 Hyperdrive configs, and steps 6 to 10 use 9 of them. So from step 11 the Worker connects to Neon's pooled endpoint, with the connection strings as Worker secrets (`APP_DATABASE_URL`, `APP_DATABASE_URL_ENTERPRISE_1`) for the least-privileged `stockroom_app` role, in place of a Hyperdrive binding. Row-level security, `forTenant` and the tenant router are unchanged; what is lost is Hyperdrive's connection pooling at the edge, so each transaction opens a fresh connection (slower, not less safe).
- **KV (`CACHE`).** One namespace is shared by steps 11 to 20, not a new one per step. Keys start with the company (`org:<orgId>:settings`, `:placement`, `:plan`), and with the shared sign-in database (from step 14) a company has the same ID in each step. So a cached entry written by one step can be read by another until it expires (60 seconds for placement, a few minutes for settings). No other company's data can appear, but one step's settings can briefly show in another. This isn't forced by a free-plan limit, so it can be fixed with a namespace per step.
- **What the step owns:** its Worker, its Neon branch, its Durable Object classes, and its rate-limit namespace.

The options for each limit are in [docs/costs-and-cleanup.md](../docs/costs-and-cleanup.md).
