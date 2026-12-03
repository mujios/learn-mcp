# Step 11 notes: Per-user state with Durable Objects

**Live MCP URL:** https://learn-mcp-step-11.mujtabamcp.workers.dev/mcp _(after deploy)_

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

# production (as in step 10, for the step-11 branch):
yarn db:migrate:all:production && yarn db:app-role:production
npx wrangler hyperdrive create learn-mcp-step-11 --caching-disabled --connection-string "<APP_DATABASE_URL_PRODUCTION>"
npx wrangler hyperdrive create learn-mcp-step-11-enterprise-1 --caching-disabled --connection-string "<APP_DATABASE_URL_PRODUCTION_HYPERDRIVE_ENTERPRISE_1>"
#   put both IDs in wrangler.jsonc
yarn db:migrate:remote
yarn deploy --secrets-file <a JSON file with BETTER_AUTH_SECRET>   # the DO migration runs with the deploy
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
