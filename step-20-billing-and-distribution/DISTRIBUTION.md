# Distribution: listing Stockroom in Claude's and ChatGPT's directories

This is the submission pack: the checklist, the listing text, the legal pages, the reviewer account plan and the screenshots each directory needs. The bootcamp doesn't require actually submitting. **"Still missing"** at the end is honest about what stands between this and a real submission.

The criteria below come from the official pages. Re-read them before submitting, because they change:
- Claude: [directory or custom connector](https://claude.com/docs/connectors/building/directory-vs-custom), [submitting to the Connectors Directory](https://claude.com/docs/connectors/building/submission), [review criteria](https://claude.com/docs/connectors/building/review-criteria);
- the `build-mcp-app` skill's directory checklist (`.claude/skills/build-mcp-app/references/directory-checklist.md`);
- OpenAI: [upload and submit your plugin](https://developers.openai.com/plugins/deploy/submission).

## The listing

| Field | Text |
| --- | --- |
| Name | Stockroom |
| One line | Sales answers and dashboards for small distributors, from your own orders. |
| Description | Stockroom connects Claude or ChatGPT to your company's sales data. Ask "how did we do last quarter?" and get a dashboard, browse and place orders, run year-end reports in the background, and search your own sales policies. Each company's data is kept apart, every action is checked against your role, and anything that deletes or overwrites data asks you first. |
| Category | Business / Sales & CRM |
| Server URL | `https://learn-mcp-step-20.mujtabamcp.workers.dev/mcp` (a custom domain before a real listing) |
| Auth | OAuth 2.1 with PKCE (Better Auth). Clients register with Client ID Metadata Documents or dynamic registration. Scopes `stockroom:read`, `stockroom:write`, `stockroom:admin` |
| Privacy policy | `https://learn-mcp-step-20.mujtabamcp.workers.dev/privacy` (draft) |
| Terms | `https://learn-mcp-step-20.mujtabamcp.workers.dev/terms` (draft) |
| Pricing | `https://learn-mcp-step-20.mujtabamcp.workers.dev/pricing`: Free, Pro $29, Business $99 a month. Stripe **test mode** in the bootcamp |
| Support | `support@stockroom.example` (placeholder) |

**Example prompts for reviewers:**
1. "How did we do last quarter?" (a dashboard)
2. "Show me the latest orders" (the orders table)
3. "I want to enter a new order" (the order form)
4. "What's our returns policy for damaged goods?" (cited policy search)
5. "What plan are we on and how much have we used?" (plan and usage)

## Claude Connectors Directory checklist

| Area | Requirement | Status |
| --- | --- | --- |
| Auth | OAuth (DCR or CIMD), or authless; no static bearer tokens | ✅ OAuth 2.1 + PKCE, CIMD and DCR, protected-resource metadata, a 401 challenge with scopes |
| Tool annotations | `title` and the right hints on every tool | ✅ `annotations.title` is copied from each tool's title by the guard. `readOnlyHint` / `destructiveHint` / `idempotentHint` are set per tool; `openWorldHint: true` on `upgrade_plan` (it reaches Stripe). A tool marked destructive without a confirmation stops the server starting |
| Tool names | ≤ 64 characters, snake case | ✅ 38 tools, all snake case |
| Destructive actions confirmed | | ✅ Typed confirmation (form elicitation) with a two-call fallback (step 16) |
| Widget theming | Transparent background, `color-scheme` meta, host CSS tokens | ✅ All six widgets |
| Widget layout | Inline height ≤ 500 px, no nested scrolling, 44 pt touch targets, WCAG-AA contrast | ⚠️ Contrast comes from host tokens. **The dashboard can exceed 500 px with 5–6 panels**, and buttons are about 32 px tall: see "Still missing" |
| External links | Through the host; origins declared | ✅ Checkout opens through URL-mode elicitation (the host opens it), with a plain link as the fallback. Allowed link origins: `https://checkout.stripe.com`, the server's own origin (pricing, privacy, terms) |
| Helper tools | Widget-only tools hidden from the model | ✅ None: every tool is meant for the model too |
| No payment inside the chat | | ✅ No card form anywhere. Checkout is Stripe's page; `get_my_plan`'s widget has no checkout |
| Screenshots | 3 to 5 PNGs, ≥ 1000 px wide, cropped to the app's response, no prompt text | ⏳ Listed below; to take |
| Test account | Credentials for the reviewer | ⏳ Plan below |

## ChatGPT plugin directory checklist

| Item | Status |
| --- | --- |
| A public `/mcp` URL over HTTPS, working as a custom MCP server (ChatGPT Plugins, formerly developer mode) | ✅ Tested in steps 4 to 19 |
| OAuth that ChatGPT completes on its own | ✅ |
| Name, description, logo, category | ⏳ Logo missing (see below) |
| Privacy policy and terms URLs | ✅ Drafts live at `/privacy` and `/terms` |
| Reviewer test account and test instructions | ⏳ Plan below |
| Tools behave well without widgets | ✅ Every widget tool also returns complete text; confirmations fall back to a confirmation token; upgrades fall back to a link |
| No harmful or misleading behaviour; data used only for the user's request | ✅ Untrusted text is quoted, never followed (step 16); no data sold or used for training (privacy policy) |
| Payments follow the platform's rules | ✅ Payment happens on Stripe's site, not in the chat. Check the plugin policy for subscriptions before a real listing |

## Reviewer test account plan

1. **A dedicated reviewer company**, "Stockroom Review", on the deployed server, seeded with the demo sales (`yarn db:seed:production --email reviewer@...`) and the wholesale policies (`yarn embed:production`).
2. **On the Business plan**, so a reviewer never hits a limit by accident. Set it through a test-mode Stripe purchase, so the billing path is real. A second **Free** company, "Stockroom Review Free", lets them see a limit and the upgrade flow.
3. **Two people:** an admin (sees everything, including billing and the audit log) and a member (to see role refusals).
4. **Credentials** go only in the directory's submission form, never in this repo. They are rotated after review, and the companies are deleted when the listing is decided.
5. **The test instructions in the form:** the five example prompts above, then:
   - "Delete order SO-…" (shows the typed confirmation);
   - "Upgrade to Pro" on the Free company: Stripe test card `4242 4242 4242 4242`, any future expiry, any CVC;
   - then "What plan are we on?".

## Screenshots to take (≥ 1000 px wide, cropped to the response)

1. The dashboard for "How did we do last quarter?"
2. The orders table with an order opened
3. The order form
4. A typed confirmation for `delete_order`
5. `get_my_plan` after a test-mode upgrade

## Privacy policy and terms

Drafts are served by the Worker at `/privacy` and `/terms` (`src/pages/pages.ts`). They say:
- **What's kept:** account; company sales data; usage and an audit log, without arguments or results; billing IDs. Card details go to Stripe only.
- **What isn't done:** no selling data, no training on it, no reading conversations.
- **Where it lives:** Cloudflare, Neon and Stripe.
- **Your rights:** export and deletion.
- **The terms:** monthly plans, limits refuse rather than charge, forecasts are trends.

## Still missing before a real submission

- **A real business and domain.** Stockroom is fictional. A listing needs a real company, a custom domain (two lines in `wrangler.jsonc`, see step 18's RELEASE.md), and real support and privacy contacts in place of the placeholders.
- **Legal review** of the privacy policy and terms.
- **Stripe live mode:** business verification in Stripe, live keys, and removing the server's test-mode-only guard. Deliberately not done in the bootcamp.
- **A logo**, plus the five screenshots.
- **Widget layout for review:**
  - cap the dashboard's height (for example at most 4 panels inline, or a collapsed "more" section) to stay under 500 px;
  - raise buttons to 44 pt touch targets;
  - re-check contrast in both themes.
- **The reviewer accounts** themselves (the plan above), created just before submitting.
- **Re-read the current criteria** at the links at the top, since they change.
