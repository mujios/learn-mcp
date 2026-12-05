# Distribution: listing Stockroom Lettings in Claude's and ChatGPT's directories

This is the submission pack: the listing text, the directory checklists, the reviewer account plan and the screenshots. The bootcamp doesn't require an actual submission. **"Still missing"** at the end lists what stands between this pack and a real one.

Re-read the official criteria before submitting, because they change:
- Claude: [directory or custom connector](https://claude.com/docs/connectors/building/directory-vs-custom), [submitting to the Connectors Directory](https://claude.com/docs/connectors/building/submission), [review criteria](https://claude.com/docs/connectors/building/review-criteria), and the `build-mcp-app` skill's directory checklist;
- OpenAI: [upload and submit your plugin](https://developers.openai.com/plugins/deploy/submission).

## The listing

| Field | Text |
| --- | --- |
| Name | Stockroom Lettings |
| One line | Rent, leases and repairs for landlords and letting agents, from your own records. |
| Description | Stockroom Lettings connects Claude or ChatGPT to your agency's properties. Ask "who hasn't paid this month?" and see the rent roll. Match a bank statement to rent invoices in the background. Raise the month's invoices, with reminders that stop as soon as rent is paid. Log repairs from a form. Ask "how are we doing?" and get a dashboard. Each agency's data is kept apart, every action is checked against your role, and ending a lease or voiding an invoice asks you first. |
| Category | Business / Real estate & property management |
| Server URL | `https://learn-mcp-step-21.mujtabamcp.workers.dev/mcp` (a custom domain before a real listing) |
| Auth | OAuth 2.1 with PKCE (Better Auth), Client ID Metadata Documents or dynamic registration. Scopes `stockroom:read`, `stockroom:write`, `stockroom:admin` |
| Privacy policy, terms, pricing | `/privacy`, `/terms`, `/pricing` on the server (drafts). Starter free, Growth $39, Agency $149 a month. Stripe **test mode** in the bootcamp |
| Support | `support@stockroom.example` (placeholder) |

**Example prompts for reviewers:**
1. "How are we doing?" (the dashboard)
2. "Who hasn't paid their rent this month?" (the rent roll)
3. "Show me the lease for flat A-103" (the lease card)
4. "I need to report a repair" (the ticket form)
5. "Which plan are we on?" (plan and usage)

## Claude Connectors Directory checklist

| Area | Requirement | Status |
| --- | --- | --- |
| Auth | OAuth (DCR or CIMD); no static bearer tokens | ✅ |
| Tool annotations | A title and the right hints on every tool | ✅ All 32 tools; the four destructive ones are wrapped in a confirmation, or the server won't start |
| Tool names | ≤ 64 characters, snake case | ✅ |
| Destructive actions confirmed | | ✅ Typed confirmation (form elicitation), with the two-call fallback |
| Widget theming | Transparent background, `color-scheme`, host CSS tokens | ✅ All five widgets |
| Widget layout | Inline height ≤ 500 px, 44 pt touch targets, WCAG AA contrast | ⚠️ The dashboard with 5 or 6 panels can pass 500 px; buttons are about 32 px tall |
| External links | Through the host | ✅ Checkout opens through URL-mode elicitation, with a plain link as the fallback |
| No payment inside the chat | | ✅ Checkout is Stripe's page |
| Screenshots | 3 to 5 PNGs, ≥ 1000 px wide, cropped to the app's response | ⏳ To take (list below) |
| Test account | Credentials for the reviewer | ⏳ Plan below |

## ChatGPT plugin directory checklist

| Item | Status |
| --- | --- |
| Public HTTPS `/mcp`, working as a custom MCP server | ✅ |
| OAuth that ChatGPT completes on its own | ✅ |
| Name, description, logo, category | ⏳ Logo missing |
| Privacy policy and terms URLs | ✅ Drafts live |
| Tools behave well without widgets | ✅ Every widget tool also returns complete text, and the ticket form falls back to `open_ticket` with arguments |
| Data used only for the user's request | ✅ Tenants' text is quoted, never followed; nothing is sold or used for training |

## Reviewer test account plan

1. A reviewer agency, "Lettings Review", seeded with the demo portfolio (`yarn db:seed:production --email reviewer@…`) and on the **Agency** plan through a test-mode purchase. A second **Starter** agency shows a limit and the upgrade flow.
2. Two people: a manager (admin) and office staff (member), to see role refusals.
3. Credentials go only in the submission form, never in this repo. They are rotated after review.
4. Test instructions: the five prompts above, then "Void invoice INV-…" (the typed confirmation), then "Upgrade to Growth" on the Starter agency (card `4242 4242 4242 4242`).

## Screenshots to take

1. The dashboard for "How are we doing?"
2. The rent roll with someone overdue
3. A lease card
4. The ticket form
5. The typed confirmation for `void_invoice`

## Still missing before a real submission

- A real business, a custom domain and real support and privacy contacts.
- Legal review of the privacy policy and terms, especially for tenants' personal data (names, phone numbers) under Pakistan's and the client's data-protection rules.
- Stripe live mode (business verification, live keys, removing the test-mode-only guard).
- A logo and the five screenshots.
- Widget layout for review: cap the dashboard at four panels inline, 44 pt buttons, a contrast check in both themes.
