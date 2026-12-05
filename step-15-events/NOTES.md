# Step 15 notes: Events

**Live MCP URL:** https://learn-mcp-step-15.mujtabamcp.workers.dev/mcp

**Project defence (milestone 4):** _(video link to add)_

Steps 7 to 14 still apply; see [TENANCY.md](TENANCY.md), which now lists events. As in step 14:
- the Worker connects to Neon without Hyperdrive;
- it shares step 13's sign-in database and its `BETTER_AUTH_SECRET`;
- its production branch lives in the second Neon project, `learn-mcp-steps-14-21`.

## Client support (from the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix), 3 December 2026)

| Client | Events (`io.modelcontextprotocol/events`) |
| --- | --- |
| Claude (web), Claude Desktop, Claude Code | not supported yet |
| ChatGPT | **webhook only** |
| MCP Inspector | not supported |

So in Claude the events are reached through **`list_recent_events`**: "what happened lately?" ChatGPT can subscribe by webhook. Any client can use `events/poll`. The book doesn't cover the extension yet (its field guide F0 lists it as "Not covered"), so I built from the [Beta specification](https://github.com/modelcontextprotocol/ext-events/blob/main/specification/beta/events/events.mdx) itself.

## The two events

| Event | When | Payload (minimal on purpose) |
| --- | --- | --- |
| `order.created` | An order is saved: `create_order`, `submit_draft`, or the order form (which calls `create_order`) | `order_ref`, `total`, `currency`, `customer` (the name only), `order_date`. No emails, no lines: `get_order` fetches the rest |
| `sales.threshold_reached` | The month's sales cross the company's `sales_threshold` (set with `update_company_settings`) | `month`, `total`, `threshold`, `currency`. Once per month and threshold |

The event ID is derived from what happened, `order.created:SO-…` or `sales.threshold_reached:2026-12:500000`. So the same event recorded twice is one row (`UNIQUE (org_id, event_id)`), and a client deduplicates by it.

## Delivery: poll and webhook (and why not push)

| Mode | Offered | How |
| --- | --- | --- |
| **Poll** (`events/poll`) | ✅ | Reads the company's **event log** (Neon `events`) after the client's cursor. `cursor: null` means "from now". The cursor is opaque (`e1.<n>`), and **numbered per company**, starting at 1 for each, so it says nothing about other companies' activity. The log is durable, so cursors replay after a crash, and `maxAgeMs`, `maxEvents`, `hasMore` and `truncated` follow the spec. `nextPollMs` is 30 s |
| **Webhook** (`events/subscribe`, `events/unsubscribe`) | ✅ | The subscription (event, arguments, URL, the client's `whsec_` secret, TTL) is stored in the subscriber's own **`UserState` Durable Object** (step 11). Neon's `event_subscribers` records which users in a company have any, so fan-out knows whom to ask. Grants run from 5 minutes to 1 day; a "no expiry" request gets the 1-day maximum |
| **Push** (`events/stream`) | ❌ `Unsupported` (`-32026`, `{feature: "deliveryMode", value: "push"}`) | Push needs one long-lived response stream per subscription, held open by the server. This server is a **stateless** `createMcpHandler` Worker that holds nothing between requests (AGENTS.md), so it offers the two modes that need nothing held open. Holding streams in a Durable Object is possible, but out of scope here |

## The pipeline

1. `create_order` (or `submit_draft`) saves the order, then **queues** `{kind: "record", envelope, orderRef}` on `learn-mcp-step-15-events` and returns. A slow or broken webhook endpoint can never slow down or break the tool call.
2. **record** (queue consumer, through the tenant router):
   - re-reads the order from the database;
   - appends `order.created`;
   - sums the month and, if the total is at or over the threshold, appends `sales.threshold_reached`, a no-op if it was already sent this month;
   - **fans out**, only to that company's subscribers: for each matching subscription in each subscriber's `UserState`, it queues a `deliver` message.
3. **deliver**:
   1. **Re-check the subscriber is still a member of the company.** If not, POST a signed `terminated` envelope and remove the subscription. Nothing else is sent.
   2. POST the event, signed with Standard Webhooks headers (`webhook-id`, the same on every retry; `webhook-timestamp`; `webhook-signature: v1,<HMAC-SHA256>`; `X-MCP-Subscription-Id`).
   3. On a retryable failure, try again up to **3 attempts**, 30 then 60 seconds apart. Then the delivery is abandoned and its category recorded (`timeout`, `http_5xx`…), which `events/subscribe` reports as `deliveryStatus` on the next refresh.

## Webhook safety (from the spec's threat model)

- **Verification before delivery.** On the first subscribe to a URL, the server POSTs a signed `verification` envelope with a one-time challenge. The endpoint must echo it (constant-time compare). Otherwise the subscribe fails with `CallbackEndpointError` (`-32027`, `challenge_failed`). This stops anyone from pointing deliveries at a victim's URL. A verified URL stays verified for a day, per user.
- **https only**, no credentials in the URL, obvious private, loopback and link-local hosts refused, and **no redirects** followed. A Worker's `fetch` can't reach a private network anyway, which also covers DNS-rebinding tricks.
- **Secrets** must be `whsec_` plus the base64 of 24 to 64 bytes. The client supplies them, and the server never generates one.
- **No response oracle.** Failures are recorded as categories only, never the endpoint's body or headers.
- **The subscription key** is `(company + user, url, name, arguments)`, and its `sub_…` id is a routing handle that no method accepts as input. One company can't unsubscribe, or rotate the secret of, another company's subscription.

**Two simplifications** (documented, allowed by the spec):
- Webhook payloads carry `cursor: null`. Replay is what `events/poll` is for, and its cursors are durable.
- No-expiry subscriptions aren't granted.

## Events leading to tasks and widgets (example flow)

The descriptors and `list_recent_events` tell the model what to do next. **Receiving an event never authorizes anything**: any follow-up is an ordinary tool call, checked as usual.
1. A rep places a big order. `order.created` arrives: *SO-20261204-… for Lahore Mart, 245,000 PKR*.
2. That order takes the month past the company's threshold, and `sales.threshold_reached` arrives: *2026-12 reached 512,400 (threshold 500,000)*.
3. The model offers: "December just passed your 500,000 target. Want the monthly chart?" It calls `get_sales_summary` by month, which shows the **sales chart widget** (step 9). Or: "Shall I build the year-end report?" It calls `generate_sales_report`, which starts the **task** with its TaskStatus widget (step 14).

## Tests (`test/events.test.ts`, 10)

- **The extension:** it is declared; `events/list` lists both events with poll and webhook; push is `-32026`, an unknown event `-32023` and bad arguments `-32602`.
- **Poll:**
  - `null` starts from now; a new order then appears once through the live queue, with exactly the five payload fields; the next poll is empty;
  - `min_total` filters, and **company B sees none of A's events**, from its own cursor `e1.0` or through `list_recent_events`;
  - a duplicate `record` message stores one event.
- **Threshold:** with a threshold of 1, two orders in a month give **one** `sales.threshold_reached`.
- **Webhooks:**
  - http, a bad secret, a private host and an endpoint that won't echo the challenge are all refused;
  - an order is delivered **only to A's subscription**, with a signature that a Standard Webhooks receiver verifies, while B's URL gets nothing;
  - a refresh keeps the same id and reports `deliveryStatus`, and unsubscribing twice gives `NotFound`;
  - **a subscriber removed from the company gets a signed `terminated` envelope**, and no event.

The data matrix now covers `events` and `event_subscribers` (19 company tables), and the tool-list test expects `list_recent_events`.

## Live checks (4 December 2026)

Deployed to `learn-mcp-step-15` (queues `learn-mcp-step-15-events`, `-order-imports` and `-order-imports-dlq`; migration 014 applied to the production branch and the enterprise database). The live smoke test signed in as demo accounts A and B through OAuth and passed **61/61**: every earlier step's checks, plus 10 for events:

- `events/list` lists `order.created` and `sales.threshold_reached`, each with poll and webhook;
- `events/poll` with `cursor: null` returns no events and a fresh cursor (`e1.0`);
- a draft submitted by A arrives **once**, through the live queue, as `order.created` (`SO-20261203-2N595H`, 1263 PKR) with exactly the five payload fields, and the next poll is empty;
- `list_recent_events` shows it to A; **B never sees it**, polling from `e1.0` or through the tool;
- `events/stream` is `Unsupported` (`-32026`), an unknown event is `NotFound` (`-32023`);
- a webhook to plain http is refused (`-32602`), and an https endpoint that doesn't echo the challenge is refused with `CallbackEndpointError` (`-32027`, `http_4xx`).

## Branches

**Production:** branch `step-15` (`br-still-violet-bez94cxh`, endpoint `ep-billowing-brook-bejpw1ub`) in `learn-mcp-steps-14-21`, made from `step-14`. **Development:** the shared dev branch, where migration 014 was applied first.

## Run, test and deploy (with yarn)

```bash
cd step-15-events
yarn install
cp .env.example .env
yarn db:migrate:all && yarn db:app-role && yarn db:migrate:local
yarn typecheck
yarn test
yarn dev

# production (step-15 branch; no Hyperdrive; step 13's D1 and its shared secret):
npx wrangler queues create learn-mcp-step-15-order-imports
npx wrangler queues create learn-mcp-step-15-order-imports-dlq
npx wrangler queues create learn-mcp-step-15-events
yarn db:migrate:production && yarn db:app-role:production
yarn db:create-dedicated --binding HYPERDRIVE_ENTERPRISE_1 --production
yarn db:migrate:all:production
yarn deploy --secrets-file <JSON: BETTER_AUTH_SECRET (shared), APP_DATABASE_URL, APP_DATABASE_URL_ENTERPRISE_1>
```

## How to trigger each event, and see it arrive

- **`order.created`:** "Order 3 green tea for Lahore Mart" (or submit a draft). Then:
  - **Claude:** "What's happened lately?" `list_recent_events` shows it.
  - **ChatGPT (webhook):** subscribe it to an https endpoint you control that echoes the challenge (a request bin or a tiny Worker), and the signed POST arrives.
  - **Any client or script:** send `events/poll` with `{"name": "order.created", "arguments": {}, "cursor": null}`, keep the returned cursor, place an order, and poll again with that cursor.
- **`sales.threshold_reached`:** "Set our sales threshold to 1000", then place an order. One crossing per month and threshold. Set it back afterwards.
- **MCP Inspector (no Events support):** call `list_recent_events`, or send the raw `events/poll` request from its request panel.

Screenshots: `claude.png` and `chatgpt.png`, showing an event received (Claude: through `list_recent_events`, noting the support status; ChatGPT: a webhook subscription or the same tool).

## Resources this step shares, and why (free-plan limits)

- **Sign-in database (D1).** The free plan allows 10 D1 databases, and steps 4 to 13 use all 10. So steps 14 to 21 share step 13's `learn-mcp-step-13-auth`, and with it `BETTER_AUTH_SECRET` (Better Auth encrypts its signing keys with it). The auth migrations stay additive so every sharing step keeps working. One account signs in to all of them, and a company has the same ID in each. Each step's business data still lives on its **own Neon branch**, so step N never reads step M's rows.
- **No Hyperdrive.** The account's free plan allows 10 Hyperdrive configs, and steps 6 to 10 use 9 of them. So from step 11 the Worker connects to Neon's pooled endpoint, with the connection strings as Worker secrets (`APP_DATABASE_URL`, `APP_DATABASE_URL_ENTERPRISE_1`) for the least-privileged `stockroom_app` role, in place of a Hyperdrive binding. Row-level security, `forTenant` and the tenant router are unchanged; what is lost is Hyperdrive's connection pooling at the edge, so each transaction opens a fresh connection (slower, not less safe).
- **KV (`CACHE`).** One namespace is shared by steps 11 to 20, not a new one per step. Keys start with the company (`org:<orgId>:settings`, `:placement`, `:plan`), and with the shared sign-in database (from step 14) a company has the same ID in each step. So a cached entry written by one step can be read by another until it expires (60 seconds for placement, a few minutes for settings). No other company's data can appear, but one step's settings can briefly show in another. This isn't forced by a free-plan limit, so it can be fixed with a namespace per step.
- **What the step owns:** its Worker, its Neon branch, its Durable Object classes, its queues and Workflow, and its rate-limit namespace.

The options for each limit are in [docs/costs-and-cleanup.md](../docs/costs-and-cleanup.md).
