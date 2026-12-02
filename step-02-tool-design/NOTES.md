# Step 02 notes: Designing good tools

**Live MCP URL:** https://learn-mcp-step-02.mujtabamcp.workers.dev/mcp

## What I built

Stockroom's account notes for sales reps, as four tools over Workers KV (binding `NOTES`):

| Tool | What it does | Annotations |
| --- | --- | --- |
| `list_notes` | ID, title, tags and creation time, paginated (`limit` 1–50, `cursor`), with an optional `tag` filter | `readOnlyHint` |
| `get_note` | One note in full, by UUID | `readOnlyHint` |
| `create_note` | Title (≤120), body (≤4,000), up to 5 lowercase slug tags | `destructiveHint: false` |
| `delete_note` | Deletes one note by UUID; a missing note is a clear error | `destructiveHint`, `idempotentHint` |

Every tool returns a one-line text summary plus `structuredContent` matching an `outputSchema`. Errors are recoverable results (`isError: true`) that tell the model what to do next, usually "call list_notes".

[DESIGN.md](DESIGN.md) compares a deliberately bad `notes` tool ([src/bad/bad-notes-tool.ts](src/bad/bad-notes-tool.ts), never registered) with these four.

## Choices I made

- **KV, not memory.** Cloudflare runs many copies of the Worker and can start or stop any of them between two calls, so a note kept in a variable would vanish, or exist on one copy only. KV is shared by every copy. It is eventually consistent (up to about a minute between regions), which is fine for notes.
- **Title and tags stored as KV metadata.** `list_notes` reads them straight from `kv.list()`, without fetching every note body, which keeps it fast and its replies small.
- **All KV keys are built in one place** ([src/notes/store.ts](src/notes/store.ts), `note:<id>`). In step 4 only that file changes, to prefix keys with the company and user.
- **The KV binding comes from `cloudflare:workers`** (`import { env }`), so the handler is still created once and the server is still built per request.
- **Note text is data.** The server instructions and the `body` description say so, because a note could contain text that looks like an instruction.
- **The tag filter works per page.** A page can come back with fewer notes than `limit` while `nextCursor` still points to more. The tool's summary says when more notes are available.

## Run, test and deploy (with yarn)

```bash
cd step-02-tool-design
yarn install
yarn typecheck
yarn test        # 7 tests: annotations, create/read across requests, tags, pagination, delete, bad input
yarn dev         # http://localhost:8787/mcp (local KV)
yarn deploy
```

The KV namespace was created once with `npx wrangler kv namespace create NOTES`. Its ID is in `wrangler.jsonc`, and it is not a secret.

## Prompts to check tool selection (Claude and ChatGPT)

1. "Note down that I called Ali at Karachi Foods and he wants a price list by Friday. Tag it follow-up." → `create_note`
2. "What notes do I have?" → `list_notes`
3. "Show me everything tagged follow-up." → `list_notes` with `tag`
4. "Open the Karachi Foods note and tell me what Ali wanted." → `list_notes`, then `get_note`
5. "Delete the Karachi Foods note." → `list_notes`, then `delete_note` (the host should ask for confirmation)

## Clients

- Claude: `claude.png`
- ChatGPT: `chatgpt.png`
