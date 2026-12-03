# Step 09 notes: Generative UI with MCP Apps

**Live MCP URL:** https://learn-mcp-step-09.mujtabamcp.workers.dev/mcp (deployed 3 December 2026)

Everything from steps 7 and 8 still applies (tenant context, router, search by meaning); see [TENANCY.md](TENANCY.md), which now lists the widgets.

## What I built

| Piece | Where | What it does |
| --- | --- | --- |
| **OrdersTable** | [widgets/orders-table/](widgets/orders-table/) | `list_orders` as a table. **Load more** fetches the next page with the same filters; clicking (or Enter on) an order opens its lines (`get_order`) |
| **SalesChart** | [widgets/sales-chart/](widgets/sales-chart/) | `get_sales_summary` as bars. **Month / Product / Customer** buttons regroup it (`get_sales_summary` again, same dates) and tell the model what the user is now looking at (`updateModelContext`) |
| **OrderForm** | [widgets/order-form/](widgets/order-form/) | New tool `open_order_form` returns the company's customers and catalog, prefilled with whatever the model understood. The user checks it and presses **Place order**, and only then does the widget call `create_order` |
| Shared widget code | [widgets/shared/](widgets/shared/) | `useStockroomApp` (connect, theme, tool input and result, a shape check), `callTool`, loading/error states, one stylesheet using the host's CSS variables |
| Build | [scripts/build-widgets.ts](scripts/build-widgets.ts) | Vite + React + `vite-plugin-singlefile`: each widget becomes one HTML file in `dist/widgets/<name>/index.html` with everything inlined (about 450 KB each; the build fails over 600 KB). `yarn dev`, `yarn test` and `yarn deploy` build them first |
| UI resources | [src/widgets/resources.ts](src/widgets/resources.ts) | `ui://stockroom/orders-table-v1.html`, `sales-chart-v1.html` and `order-form-v1.html`, MIME type `text/html;profile=mcp-app`, imported into the Worker as text. The CSP allows no outside origin at all |
| Tool links | [src/tools/orders.ts](src/tools/orders.ts) | `registerAppTool` with `_meta.ui.resourceUri` (and the older `ui/resourceUri` key) on `list_orders`, `get_sales_summary` and `open_order_form` |
| Capability | [src/index.ts](src/index.ts) | The server advertises the `io.modelcontextprotocol/ui` extension |
| CI | [.github/workflows/step-09-widgets.yml](../.github/workflows/step-09-widgets.yml) | Builds the widgets, fails if any references an external script or stylesheet, and type-checks widgets, Worker and scripts |

## How it works (book lessons 20.3 and 20.6)

1. A tool's definition carries `_meta.ui.resourceUri`. The host sees it, reads that `ui://` resource from our server (a self-contained HTML page), and renders it in a **sandboxed iframe** beside the tool's result.
2. The host passes the tool's arguments (`ontoolinput`) and its result (`ontoolresult`) into the iframe. The widget draws from `structuredContent`, the same data the model gets.
3. The widget talks back only through the host, with the standard `App` class from `@modelcontextprotocol/ext-apps`:
   - `callServerTool`: the host calls one of our tools as an ordinary `tools/call`, **with the user's own token**. Our server verifies the token, resolves the company and checks the role again, exactly as for the model.
   - `updateModelContext`: tells the model what happened ("the user placed order SO-1301 from the form") without posting a chat message.
4. The iframe can't reach the network, our server or the host page. It has no token and no company ID. It can only ask the host to call a tool.

## Portability: standard APIs only

- **Only `@modelcontextprotocol/ext-apps`** (`App`, `useApp`, `useHostStyles`, `registerAppTool`, `registerAppResource`). No `window.openai` or anything Claude-only. A test checks that no widget mentions `window.openai`.
- **Hosts without screens lose nothing.** Every widget tool still returns a complete text summary and the full `structuredContent`, so the model can answer in text. `open_order_form` also lists the products in its text, so a host without screens can confirm details and then call `create_order`.
- **Theme.** `useHostStyles` applies the host's CSS variables (colours, fonts, radii) and its light or dark theme (`data-theme` and `color-scheme` on `<html>`). The stylesheet uses those variables, with `light-dark()` fallbacks for hosts that send none.
- **Versioned URIs** (`-v1.html`). Hosts cache UI resources, so a new widget version gets a new URI.

## Which screen the model picks (book lesson 20.10: fixed screens)

The model chooses one of three **fixed** screens and fills it with data. It doesn't compose screens (that is step 19) or write HTML (never). The descriptions steer the choice:

| The user says | Tool | Screen |
| --- | --- | --- |
| "Show me our latest orders" / "orders from Lahore Mart last month" | `list_orders` | Orders table |
| "How did sales go this year? Chart it by month" / "which products sell best?" | `get_sales_summary` | Sales chart |
| "I need to put in an order for Lahore Mart: 10 bags of basmati rice" | `open_order_form` | Order form, prefilled |
| "What's in order SO-1100?" | `get_order` | Text (one order reads fine as text) |
| "Can I give a new customer 15% off?" | `search_sales_policy` | Text with citations |

## Payload and size

- Tool results stay small: at most 25 orders per page, 50 summary rows, and 200 customers and 200 products in the form.
- A widget is about 450 KB: React and the ext-apps client, all inlined, because the iframe's CSP blocks scripts from anywhere else. The host fetches it once per URI, not on every tool result. React accounts for most of it.

## Checked in a real browser

I checked the built widgets in Chrome through ext-apps' own **`AppBridge`** (the host side of the protocol), with a throwaway harness that isn't committed:
- **Orders table:** clicking SO-1240 called `get_order {"order_ref":"SO-1240"}` and showed its lines. **Load more** called `list_orders {"limit":6,"cursor":"abc"}`, keeping the model's filters.
- **Sales chart:** **Product** called `get_sales_summary` and redrew the bars.
- **Order form:** it was prefilled (Lahore Mart, 10 × Basmati Rice). Adding Green Tea × 4 showed a total of PKR 28,144. **Place order** called `create_order` with exactly those lines, showed "Order SO-1301 placed", and told the model through `updateModelContext`.
- All three render in light and dark themes, with no console errors.

## Tenant isolation

- The widget HTML is the same for every company and holds no data (a test compares A's and B's copies byte for byte).
- Every call a widget makes is a normal tool call with the user's token, so the company is resolved again on the server each time (step 7).
- `open_order_form` keeps a prefilled customer or product only if it is the company's own. With B's customer email, A's form starts empty and says so, and B's customer name appears nowhere in the result.
- `create_order` from the form, with A's token and B's customer, is refused and saves nothing.

## Tests

`test/widgets.test.ts` (11 tests):
- the three `ui://` resources are listed with the MCP Apps MIME type, are self-contained (no external script or stylesheet, no `window.openai`) and are identical for two companies;
- the three tools carry `_meta.ui.resourceUri` and the older `ui/resourceUri` key;
- the text fallback is complete;
- the form returns the catalog, matches product names to the catalog's spelling, drops unknown products and says so, and refuses another company's customer;
- the form's `create_order` call is priced by the server.

The tool-list test now expects `open_order_form`.

## Branches

**Production:** the Neon branch `step-09` (`br-mute-dust-bdnu6jmc`, endpoint `ep-jolly-cherry-bdvcon6k`), made from step-08 on 3 December 2026 through the Neon API, so it starts with that branch's schema and data. `DATABASE_URL_PRODUCTION` points at it, so the `:production` scripts now run (`yarn db:migrate:production` found it up to date), and `stockroom_app` has its own password there. Hyperdrive (caching off): `learn-mcp-step-09` (`dc2e3a25a0984648b10e3b22ced5383d`) and `learn-mcp-step-09-enterprise-1` (`6adc028751de4803b236a80947f3210b`) for the dedicated `stockroom_enterprise_1` database. **Development** (`yarn dev`, `yarn test`) still uses the shared dev branch `br-twilight-feather-bd4o3pqa`, which steps 5 to 10 all use for tests; that's where new migrations are tried first. A later step's migrations go to its own production branch, so this step's live server isn't affected while it is graded.

## Run, test and deploy (with yarn)

```bash
cd step-09-generative-ui-mcp-apps
yarn install
cp .env.example .env                      # as in step 8
yarn db:migrate:all && yarn db:app-role && yarn db:migrate:local
yarn typecheck                            # Worker, scripts and widgets
yarn build:widgets                        # dist/widgets/<name>/index.html
yarn test                                 # builds the widgets, then all tests
yarn dev                                  # http://localhost:8787/mcp

# production, once (as in step 8, for the step-09 branch):
yarn db:migrate:all:production && yarn db:app-role:production
npx wrangler hyperdrive create learn-mcp-step-09 --caching-disabled --connection-string "<APP_DATABASE_URL_PRODUCTION>"
npx wrangler hyperdrive create learn-mcp-step-09-enterprise-1 --caching-disabled --connection-string "<APP_DATABASE_URL_PRODUCTION_HYPERDRIVE_ENTERPRISE_1>"
#   put both IDs in wrangler.jsonc
yarn db:migrate:remote
npx wrangler secret put BETTER_AUTH_SECRET
yarn deploy                               # builds the widgets first
yarn db:seed:production --email you@example.com
yarn embed:production --email you@example.com --policies wholesale
```

## Test checklist for Claude and ChatGPT

For each of claude.ai, Claude Desktop and ChatGPT (custom MCP server):
1. **Table:** "Show me our latest orders". The table renders. Click an order to see its lines, then **Load more**.
2. **Chart:** "Chart our sales by month this year". Bars render. Click **Product**, then ask "what am I looking at?" (the model should know, through `updateModelContext`).
3. **Form:** "I want to order 10 bags of basmati rice for Lahore Mart". The form opens prefilled. Add a line and **Place order**. The confirmation shows the new reference, and "show me order SO-…" finds it.
4. **Theme:** switch the host between light and dark. The widget follows.
5. **Errors:** as a member of another company, or after being removed (`remove_member`), a widget's **Load more** shows the server's refusal as a message, not a blank box.
6. **Fallback:** in the MCP Inspector (no screens), the same three tools return readable text.

Differences to watch for:
- Claude Desktop caches widgets until it's fully quit; the versioned URIs avoid stale widgets after a deploy.
- ChatGPT shows a widget's frame with its own border.
- Some hosts ask before letting a widget call a tool that writes (`create_order`). That prompt is the host's, not ours.

Screenshots: `claude.png` and `chatgpt.png`, each showing one of the widgets (table, chart or form) rendering in the chat.
