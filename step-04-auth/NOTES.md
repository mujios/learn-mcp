# Step 04 notes: Authorization with Better Auth and D1

**Live MCP URL:** https://learn-mcp-step-04.mujtabamcp.workers.dev/mcp

**Project defence (milestone 1):** _link to the recording_

## What I built

The notes server from steps 2 and 3, now behind OAuth sign-in. Every user belongs to a company (a tenant) with a role, and sees only their own notes.

| Piece | Where | What it does |
| --- | --- | --- |
| Better Auth | [src/auth/options.ts](src/auth/options.ts) | The OAuth 2.1 authorization server, with email and password sign-in, companies, roles and SSO |
| D1 `learn-mcp-auth` | [migrations/0001_better_auth.sql](migrations/0001_better_auth.sql) | Auth data only: users, sessions, companies, members, OAuth clients, consents, signing keys and SSO providers |
| `/mcp` guard | [src/index.ts](src/index.ts) | Verifies the token, re-reads membership and role from D1, then builds the MCP server for that caller |
| Pages | [src/pages/](src/pages/) | `/sign-in`, `/select-company`, `/consent`, `/settings/sso` |
| Notes | [src/notes/store.ts](src/notes/store.ts) | KV keys are `org:<orgId>:user:<userId>:note:<noteId>` |
| New tools | [src/tools/company.ts](src/tools/company.ts) | `get_current_user` (anyone) and `list_company_members` (admin only) |

## How a connection works

1. Claude or ChatGPT calls `/mcp` with no token. The Worker answers **401** with `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"`.
2. That document (RFC 9728) names the resource (`.../mcp`) and its authorization server (`.../api/auth`). The client then reads `.../.well-known/oauth-authorization-server/api/auth`, the RFC 8414 metadata.
3. **The client registers.** The metadata says `client_id_metadata_document_supported: true`, so a 2026-07-28 client uses its **Client ID Metadata Document**: its `client_id` is an HTTPS URL to a JSON file describing it. A client that only knows **Dynamic Client Registration** (deprecated in this spec version, but still allowed) uses `registration_endpoint` instead.
4. The browser opens `/sign-in`. You sign in or sign up, then `/select-company` appears, but only if you belong to more than one company. Then `/consent`, which shows the app and the address the code will be sent back to.
5. The client swaps the code for an access token. It needs PKCE S256, and `resource` must be `.../mcp`. The token is a signed JWT with `aud` set to `.../mcp`, `sub` to the user and `org_id` to the chosen company.
6. Every `/mcp` call is checked as follows: the signature against our own keys, the issuer, that the audience is `/mcp`, and expiry. Then the membership is looked up in D1, so a removed user gets **403** on the next call and a role change applies at once. The resulting identity `{userId, orgId, companyName, role}` reaches the tools through `authInfo`. **No tool takes a user or company ID as input.**

### Which registration method Claude and ChatGPT used

_Fill in after connecting both:_ run

```bash
npx wrangler d1 execute learn-mcp-auth --remote --command "SELECT clientId, name, createdAt FROM oauthClient"
```

A `clientId` that is an `https://` URL means the client used a Client ID Metadata Document. A random string means it used Dynamic Client Registration.

| Client | Method |
| --- | --- |
| claude.ai | _CIMD or DCR_ |
| ChatGPT | _CIMD or DCR_ |

## Choices I made

- **Better Auth's `mcp()` plugin is the OAuth provider**, with `jwt()` for signed tokens and `cimd()` for client metadata documents. `requireMcpAuth` verifies tokens in-process, reading our keys from the same Better Auth instance with no HTTP round trip. I pass `resource: <origin>/mcp` explicitly. Without it, Better Auth expects tokens issued for the base URL, so every real token would have been refused.
- **The company is in the token; the role is not.** `org_id` records the company you chose when connecting, and consent is stored per company. The role is read from D1 on every request: a role in a token would stay valid for the token's whole hour after a demotion.
- **A personal company on sign-up.** A database hook creates "`<name>`'s company" with the new user as `admin`, so every user is always in at least one tenant. The organization plugin's `creatorRole` is `admin`, so the only roles are `member` and `admin`. An unexpected role, such as `owner`, is treated as `member`: least privilege.
- **Notes are private per user, not just per company.** Two people in the same company can't see each other's notes, as the brief asks. KV keys are only ever built from verified, format-checked IDs (`[A-Za-z0-9_-]`), so no ID can sneak a `:` into a key.
- **The auth instance is built on the first request.** Building it reads D1, and Workers forbids I/O at start-up. It holds configuration only, never request data.
- **The schema is generated, not hand-written.** `yarn auth:migration <name>` builds the same Better Auth config against Node's built-in SQLite and writes only the missing SQL to `migrations/`. `yarn db:migrate:local` and `yarn db:migrate:remote` apply it with Wrangler.
- **Client metadata documents are fetched on Workers by [src/auth/cimd-fetch.ts](src/auth/cimd-fetch.ts).** The plugin's own fetcher needs Node's DNS and `https` modules to pin addresses. On Workers it isn't needed: a Worker's `fetch` goes out from Cloudflare's edge to the public internet and has no private network to reach. So the fetcher keeps the checks that still matter: HTTPS only, no private or metadata IP literals, no redirects, and a 5-second timeout.

## Security review

| Area | Status |
| --- | --- |
| Token validation | The signature is checked against our JWKS, along with issuer, `aud` = `/mcp` and expiry. Tests show that garbage tokens and tokens with edited claims get 401. Membership is re-checked on every call, and a removed user gets 403. |
| Redirect URIs | Must match exactly what the client registered. PKCE S256 is required. The consent page shows the redirect host, so a look-alike app is visible before you click Allow. |
| Client registration | CIMD is preferred. Unauthenticated DCR stays on because the spec allows it and some clients need it; the consent screen is the safeguard. |
| Secrets | `BETTER_AUTH_SECRET` is set with `wrangler secret put` (production) and `.dev.vars` (local, git-ignored), with different values in each. Tests use their own fixed test-only value. `.dev.vars.example` holds placeholders only. |
| CORS | `*` only on discovery, `/mcp`, token, register and JWKS. None of these use cookies. The cookie-based endpoints (sign-in, consent) get no CORS headers and are protected by Better Auth's origin check (`trustedOrigins` = our origin only). |
| Pages | Strict CSP (`script-src 'self'`, no inline scripts, `frame-ancestors 'none'` against clickjacking), `no-referrer` so OAuth query parameters don't leak, and dynamic text set only with `textContent`. `?next=` is resolved like the browser resolves it and accepted only if it stays on our origin. A plain "starts with `/`" check let `/\evil.com` through, because browsers read `\` as `/`. |
| SSO provider registration | The server enforces it: the SSO plugin checks that the caller is an admin or owner of that company, and the page's check is only for convenience. A test shows that a member gets 403 and an admin gets 200. |
| Squatting an email address | Email addresses aren't verified, so someone could sign up as `ceo@acme.com` first. That doesn't give them the real CEO's SSO login: Better Auth never links an SSO sign-in to a password account whose email was never proven (`requireLocalEmailVerified`, pinned in the config). Password sign-up is also refused for any domain whose SSO provider has **proved** it owns the domain (DNS check), so a squatter can't take the address and block the real person. Unverified providers don't count, or any admin could register `gmail.com` and block everyone's sign-up. Domains are compared exactly, never as a `LIKE` pattern. A test checks all of this. |
| Brute force | Better Auth rate-limits sign-in and sign-up per IP (`AUTH_RATE_LIMIT=on`). The limits are per Worker instance until a Durable Object holds them (step 11). |
| Known gaps, for later steps | Email addresses aren't verified (no email sending yet), so SSO is how a company vouches for its staff. A token stays valid until it expires (1 hour), but membership is re-checked on every call. |

## Single sign-on (SSO) for a client company

Built with `@better-auth/sso`, using OIDC:

- **How a company sets it up:** a company **admin** signs in, opens **`/settings/sso`**, and registers the company's identity provider: a provider ID, the issuer URL, the email domain, and a client ID and secret. The client secret goes from that form straight into D1, never through a chat. In the identity provider, the redirect URI to configure is `https://learn-mcp-step-04.mujtabamcp.workers.dev/api/auth/sso/callback/<provider-id>`.
- **How staff sign in:** **Sign in with your company (SSO)** on `/sign-in`, with their work email. Better Auth finds the provider by email domain, sends them to Okta or Entra, and on return continues the same connection flow as before (`/select-company`, then `/consent`). SSO users **join the provider's company as `member`** (`organizationProvisioning`).
- **How SSO and the connector's OAuth fit together:** the connector's OAuth is between *Claude or ChatGPT and our server*. SSO is just one way the person proves who they are on our sign-in page. SSO answers "who is this?". Our server still decides what they may do, from their role in our D1.
- **Domain verification is on** (`SSO_DOMAIN_VERIFICATION=on`). A provider must prove, with a DNS TXT record, that it owns its email domain before anyone can sign in through it. Otherwise one company could register another company's domain and catch its staff's sign-ins. Even without it, an unverified provider is never trusted to link into an existing account.
- **To try it with a test identity provider whose domain you don't own** (for example a free Okta developer tenant): set `"SSO_DOMAIN_VERIFICATION": "off"` in `wrangler.jsonc` temporarily, deploy, test, then set it back to `"on"`.

_SSO test result:_ _(fill in after testing with an Okta or Entra test tenant)_

## Enterprise-Managed Authorization (ID-JAG) vs SSO

- **SSO:** each employee still connects the app themselves: they click Connect, sign in through the company's identity provider, and click Allow. The company controls *how* they sign in, not *whether* the app may connect.
- **Enterprise-Managed Authorization** (an official MCP extension): the company's identity provider decides, once, which employees may use our server. When an employee's AI app connects, it gets an **ID-JAG** (an identity assertion grant, a signed JWT) from the company's identity provider and sends it to our token endpoint. Our server swaps it for an ordinary access token, with no consent screen for each person. Access starts and ends with the company's policy.
- **What our auth server would need to accept an ID-JAG:**
  1. Accept the JWT-bearer token request carrying the ID-JAG.
  2. Verify it against the identity provider's published keys (its JWKS), and check the issuer (a provider registered to a company), the audience (our issuer) and the expiry.
  3. Map its `sub` (and `email`, for existing accounts) to a user and their company, using the SSO provider's company link.
  4. Re-check membership and role as usual, then issue our own token for `/mcp` with that `org_id`.
- **Does Better Auth support it?** Not yet. Better Auth 1.7.29's OAuth provider supports the authorization-code, refresh-token and device grants, but no JWT-bearer or ID-JAG grant. So, as the brief says, it's documented here and not built.

## Run, test and deploy (with yarn)

```bash
cd step-04-auth
yarn install
cp .dev.vars.example .dev.vars     # then put a random BETTER_AUTH_SECRET in it
yarn db:migrate:local              # create the auth tables in the local D1
yarn typecheck
yarn test                          # 30 tests, real OAuth flow inside workerd
yarn dev                           # http://localhost:8787 (open /sign-in)

# production, once:
npx wrangler d1 create learn-mcp-auth          # done; its ID is in wrangler.jsonc
yarn db:migrate:remote
npx wrangler secret put BETTER_AUTH_SECRET     # a new random value
yarn deploy
```

The tests (`yarn test`, 30 of 30 passing) connect real users through the whole OAuth flow (register, authorize with PKCE, sign up, choose a company, consent, token) and then show that:

- `/mcp` without a token returns **401** with the right discovery URL, and the metadata documents are correct.
- Garbage tokens and tokens with edited claims are refused, and real tokens have `aud` = `/mcp` and the chosen `org_id`.
- Users in **different companies** can't list, get, read as a resource, or delete each other's notes.
- Two users in the **same company** can't see each other's notes either.
- A **member** gets the "Forbidden (403)" result from `list_company_members`, and an admin gets the member list.
- A promotion and a demotion apply on the **next call, with the same token**, and a **removed** member gets HTTP 403.
- All the step 2 and step 3 notes, resource and prompt tests still pass, for a signed-in user.

## Connecting from each client

- **claude.ai or Claude Desktop:** Settings â†’ Connectors â†’ **Add custom connector** â†’ paste the URL above â†’ **Connect**. Your browser opens `/sign-in`. **Create an account**, click **Allow**, then ask "Who am I connected as?" and "Save a note: call Ali at Karachi Foods on Friday".
- **ChatGPT** (Settings â†’ Apps & Connectors â†’ Advanced â†’ developer mode, then create a connector): use the same URL with OAuth authentication and sign in the same way.
- Screenshots: `claude.png` and `chatgpt.png` in this folder, showing the sign-in and your own notes.

## Resources this step shares, and why (free-plan limits)

- **KV:** the notes namespace is shared with step 2, not a new `learn-mcp-step-NN-notes` namespace as the bootcamp asks. Each step's notes are under keys that start with the user, so a note written in one step shows in the other. That is acceptable for practice data, but a client deployment gets its own namespace. KV has no free-plan limit that forces this, so it can be fixed.

The options for each limit are in [docs/costs-and-cleanup.md](../docs/costs-and-cleanup.md).
