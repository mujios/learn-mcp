# Step 01 notes: Hello World

**Live MCP URL:** https://learn-mcp-step-01.mujtabamcp.workers.dev/mcp

## What I built

A minimal remote MCP server for Stockroom on Cloudflare Workers, served over Streamable HTTP at `/mcp`, with two read-only tools:

- `greet`: takes a required `name` (1 to 100 characters) and returns a greeting, as text plus `structuredContent`.
- `get_time`: takes an optional IANA `timezone` (defaults to UTC) and returns the current time. An unknown zone returns a recoverable error (`isError: true`) that tells the model how to fix it.

## How it is built

- `src/index.ts`: `createMcpHandler` from `agents/mcp/server` is created **once** at module level. On every request it calls `createServer()`, which builds a **new** `McpServer` (MCP SDK v2) and registers the tools. Nothing about a request is kept in module scope.
- `src/tools/*.ts`: one file per tool, each with a Zod input schema, an output schema and `readOnlyHint` annotations.
- The handler speaks both the 2026-07-28 stateless protocol (the version and capabilities in every request's `_meta`) and, through its default `legacy: "stateless"` lane, 2025-era clients that still send `initialize`. I checked both: the tests use the 2026 format, and curl checked a 2025 `initialize` and `tools/call` against `yarn dev`.

### Why the server is built per request

If the `McpServer` were created once at module level, every request handled by the same Worker isolate would share one server object. Under concurrent requests, its transport connection and request bookkeeping would be shared too. One request could get another's response, or fail because the server is already connected. Per-request state could also leak from one user to another, which is exactly what the later multi-tenant steps must never allow. The test `keeps no state between concurrent requests` sends 20 `greet` calls at once and checks that each response has its own name.

## Run, test and deploy (I use yarn, not npm)

```bash
cd step-01-hello-world
yarn install
yarn typecheck   # wrangler types && tsc (TypeScript 7, noEmit)
yarn test        # Vitest inside the Workers runtime (@cloudflare/vitest-plugin)
yarn dev         # local server at http://localhost:8787/mcp
yarn deploy      # wrangler deploy, as Worker learn-mcp-step-01
```

Inspect it locally: with `yarn dev` running, run `yarn dlx @modelcontextprotocol/inspector`, choose **Streamable HTTP** and connect to `http://localhost:8787/mcp`.

## Choices and changes

- **vitest 4.1.12, not 5:** vitest 5 refuses to install on Node 25 (it supports 22, 24 and 26+). The Cloudflare plugin supports both.
- **`@cloudflare/vitest-plugin`** instead of `@cloudflare/vitest-pool-workers`, which has been renamed and gets no more updates.
- Added an output schema and `structuredContent` to both tools, so clients get structured data and a short text summary.

## Clients

- Claude: _screenshot `claude.png`_
- ChatGPT: _screenshot `chatgpt.png`_
