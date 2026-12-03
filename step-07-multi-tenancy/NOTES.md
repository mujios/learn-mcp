# Step 07 notes: Multi-tenant architecture

**Live MCP URL:** https://learn-mcp-step-07.mujtabamcp.workers.dev/mcp (deployed 3 December 2026)

The design decisions, the list of every place company data is touched, and the cross-tenant test results are in **[TENANCY.md](TENANCY.md)**. This file is what I built and how to run it.

## What I built

| Piece | Where | What it does |
| --- | --- | --- |
| Tenant context | [src/tenant/context.ts](src/tenant/context.ts), [src/tenant/resolve.ts](src/tenant/resolve.ts) | `{orgId, userId, companyName, role, tier, database, requestId}`, built once per request: company and user from the token, membership and role from D1 on every request, tier from the directory. Plus `tenantKey`, `tenantObjectName`, `companyObjectName` and `TenantEnvelope` |
| Tenant router | [src/tenant/router.ts](src/tenant/router.ts) | Turns a company into a `TenantDatabase`: the shared Hyperdrive config, or the company's own. Tools only call `db.run()` |
| Directory and settings | [db/migrations/007_tenants_and_settings.sql](db/migrations/007_tenants_and_settings.sql) | `tenants (org_id, tier, database_binding)` and `company_settings`, both with forced RLS, on every database |
| Dedicated database | `stockroom_enterprise_1`, binding `HYPERDRIVE_ENTERPRISE_1` | Same migrations; no demo rows; RLS on there too |
| Scripts | [scripts/](scripts/) | `db:migrate:all` (every tenant database, and it stops if the directory names one it can't reach), `db:create-dedicated`, `db:set-tier`, and `db:seed` (which knows which database a company lives in) |
| Company tools | [src/tools/company.ts](src/tools/company.ts) | `get_current_user` (now with the tier), `list_my_companies`, `get_company_settings`, `update_company_settings` (admin), `invite_member` (admin), `remove_member` (admin), `list_company_members` (admin) |
| Orders by reference | [src/tools/orders.ts](src/tools/orders.ts), [src/resources/orders.ts](src/resources/orders.ts) | `get_order` and the `order://{order_ref}` resource: real targets for "guessed ID" and "guessed URI" attacks |
| Accept an invitation | `/accept-invite?id=…` ([src/pages/](src/pages/)) | Better Auth's organization plugin: only the invited email can accept |
| Cross-tenant suite | [tests/tenancy/](tests/tenancy/) | A shared company against a dedicated one: 25 attempts, every one must fail |

All 14 tools, and the `order://` resource, go through the tenant context and router. None takes a company or user ID.

## How it fits together

1. The token is verified (step 4). `resolveTenant` reads the membership and role from D1, so a removed or demoted user is caught here on every request. It then reads where the company lives: KV `org:<orgId>:placement`, or else the `tenants` row in the shared database, read *as that company* so RLS lets it see only its own row. With no row, the company is on the shared tier. If the lookup fails, or names an unknown binding, the request gets **503**, never a fall-back to the shared database.
2. `databaseFor(env, ctx)` returns a `TenantDatabase` whose `run(work)` is `forTenant` on the right Hyperdrive binding: a transaction with `app.tenant_id` set to the company.
3. Each tool and the resource get `(db, ctx)`. Tool code is identical for both tiers.

## Settings, and the KV cache

`company_settings` holds the currency (PKR, USD, EUR, GBP, AED or SAR), the month the fiscal year starts (the default is 7, July, Pakistan's fiscal year), and a sales threshold. With no row, the company gets the defaults. Reads come from KV under `org:<orgId>:settings` (5 minutes), or else from the company's own database through the router. `update_company_settings` is admin-only: it upserts the row (as that company, under RLS) and **deletes** the KV entry, so the next read anywhere fetches the new values.

## Members

- `invite_member` (admin) writes an invitation into Better Auth's `invitation` table, the organization plugin's own, valid for 7 days. If a matching pending one exists, it reuses it. It returns a link to `/accept-invite?id=…`. That page signs the person in, then calls the plugin's `accept-invitation`, which checks that the signed-in email is the invited one. There's no email sending yet, so the admin shares the link. **The link holds a secret.** Email addresses aren't verified, so anyone can sign up as the invited address, and an invitation's ID isn't secret either (Better Auth shows it to the company's members). So the link also carries a random 32-byte token. D1 stores only its SHA-256 hash ([migrations/0002_invitation_tokens.sql](migrations/0002_invitation_tokens.sql)), and the auth hooks require it for viewing, accepting and rejecting an invitation. Invitations created any other way have no token, so they can't be accepted. Both invitation-listing endpoints are refused as well. An automated security review caught both gaps. Proper email verification (sending mail) is the long-term fix, planned for step 16.
- `remove_member` (admin) deletes the `member` row. The person's very next request gets **403**, because membership is checked on every request. You can't remove yourself or the last admin.
- `list_my_companies` lists every company you're in, and marks the one this connection uses. To work in another, you reconnect and choose it. No tool switches companies.

## Choices I made

- **The directory lives in the shared database, not D1.** D1 stays for sign-in data only (AGENTS.md). The directory has RLS like every company table, so the Worker can read only the row of the company it's acting for. Moving a company between tiers is an operator script (`db:set-tier`, as the owner), never a tool.
- **The placement is cached for 60 seconds** (KV's minimum). The tier rarely changes, and `db:set-tier` deletes the cached entry anyway. Without the cache, every request would pay a second database round trip.
- **Moving a company between tiers doesn't move its rows.** In real life you'd move them first (dump, then restore into the dedicated database). Here an enterprise company starts empty, and `db:seed` fills it from the demo data across databases.
- **The dedicated database is a second database on the same Neon branch.** In production, the same binding can point at a separate Neon project (its own compute, region and backups) with no code change. See TENANCY.md.
- **The `stockroom_app` role belongs to the whole branch**, so the dedicated database uses the same password. `db:app-role` updates every connection string when it rotates the password.

## Branches

**Production:** the Neon branch `step-07` (`br-sparkling-smoke-bd2dwsqu`, endpoint `ep-small-rain-bdl2uy04`), made from step-06 on 3 December 2026 through the Neon API, so it starts with that branch's schema and data. `DATABASE_URL_PRODUCTION` points at it, so the `:production` scripts now run (`yarn db:migrate:production` found it up to date), and `stockroom_app` has its own password there. Hyperdrive (caching off): `learn-mcp-step-07` (`c13b98cc805d49c9a76b8c051e6832fd`) and `learn-mcp-step-07-enterprise-1` (`f622c0c2fe4f4478b38b1f978d81fe3b`) for the dedicated `stockroom_enterprise_1` database. **Development** (`yarn dev`, `yarn test`) still uses the shared dev branch `br-twilight-feather-bd4o3pqa`, which steps 5 to 10 all use for tests; that's where new migrations are tried first. A later step's migrations go to its own production branch, so this step's live server isn't affected while it is graded.

## Run, test and deploy (with yarn)

```bash
cd step-07-multi-tenancy
yarn install
cp .env.example .env                      # secret + owner strings for step-07-dev and step-07
yarn db:migrate                           # the shared database (001–007)
yarn db:app-role                          # stockroom_app logs in; its string goes to .env
yarn db:create-dedicated --binding HYPERDRIVE_ENTERPRISE_1   # stockroom_enterprise_1
yarn db:migrate:all                       # every tenant database, any time
yarn db:migrate:local                     # auth tables in the local D1
yarn typecheck
yarn test                                 # 138 tests (~6 minutes locally)

# put a company on the enterprise tier. Tools never show IDs; an operator finds one in D1:
#   npx wrangler d1 execute learn-mcp-step-07-auth --local --command "SELECT id, name FROM organization"
yarn db:set-tier --org <orgId> --tier enterprise --binding HYPERDRIVE_ENTERPRISE_1

# production, once:
yarn db:migrate:production && yarn db:app-role:production
yarn db:create-dedicated --binding HYPERDRIVE_ENTERPRISE_1 --production
npx wrangler hyperdrive create learn-mcp-step-07 --caching-disabled --connection-string "<APP_DATABASE_URL_PRODUCTION>"
npx wrangler hyperdrive create learn-mcp-step-07-enterprise-1 --caching-disabled --connection-string "<APP_DATABASE_URL_PRODUCTION_HYPERDRIVE_ENTERPRISE_1>"
#   put both IDs in wrangler.jsonc
yarn db:migrate:remote
npx wrangler secret put BETTER_AUTH_SECRET
yarn deploy
```

**To confirm which database a company's queries reached:**
- `get_current_user` says `shared` or `enterprise`.
- In the Cloudflare dashboard, **Hyperdrive → learn-mcp-step-07** and **→ learn-mcp-step-07-enterprise-1** each show their own query metrics, so an enterprise company's calls appear only on the second.
- On Neon, `SELECT datname, numbackends FROM pg_stat_database` shows connections to `stockroom_enterprise_1` while that company is active.

## Try it in Claude and ChatGPT

Use two users, in two different companies (two browsers, or one private window):
1. As each: "Show my latest orders." Each sees only its own.
2. As a **member**: "Change our currency to USD." Refused with Forbidden (403). As an **admin**: the same request succeeds.
3. "Which companies am I in?" Then reconnect the connector and pick the other company.
4. As company A: "Show me order MARKER-B-1" (or any reference from B). The answer is "not found".
5. As an admin: "Invite ali@example.com as a member." Open the link as that user, then "Remove ali@example.com". Ali's next request is refused.

Screenshots: `claude.png` and `chatgpt.png`, showing two users in different companies each seeing only their own data, and a cross-company request being refused.
