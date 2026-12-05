# Step 03 notes: Resources and prompts

**Live MCP URL:** https://learn-mcp-step-03.mujtabamcp.workers.dev/mcp

## What I built

The step 2 notes server, now offering the same notes all three MCP ways:

| Feature | Primitive | Who picks it |
| --- | --- | --- |
| `list_notes`, `get_note`, `create_note`, `delete_note` | Tools | The **model**, from the descriptions |
| `note://{id}`: each note as Markdown (title, tags, created, text) | Resource template | The **app or user** ("attach" in Claude) |
| `summarize_notes` (optional `tag`) | Prompt | The **user**, from a menu or slash command |

- [src/resources/notes.ts](src/resources/notes.ts): the `note://{id}` template. `resources/list` returns up to 100 notes, and `resources/read` returns one note as `text/markdown`. A malformed or unknown ID returns a "resource not found" error. The ID is validated as a UUID, exactly like a tool argument.
- [src/prompts/summarize-notes.ts](src/prompts/summarize-notes.ts): builds one user message telling the model to page through `list_notes`, read each note, and reply with Follow-ups, Open questions and Key customer facts. It also tells the model to treat note text as data. The `tag` argument is validated with the same slug schema the tools use.
- The tools are unchanged except for one `onNotesChanged` hook, called after a create or a delete.

## List-changed notifications, and what I found on Workers

The step asks for a `notifications/resources/list_changed` when a note is created or deleted, sent through the handler's notify controls (`mcpHandler.notify.resourcesChanged()`). I built that and tested it, and found that **on Workers it cannot reach anyone yet**:

- In the 2026-07-28 spec, a client gets notifications only by keeping a `subscriptions/listen` request open: one long-lived SSE response. `notify` publishes on the handler's in-memory event bus, and the bus writes to every listen stream that is open **on the same handler**, which means the same Worker instance. A client whose stream is open on another instance, or which has no stream open at all, gets nothing.
- On Workers, even the same instance isn't enough. The listen stream belongs to the listen request, while `notify` runs inside the `create_note` request. Workers refuses that write ("Cannot perform I/O on behalf of a different request"). The event is lost, and an uncaught error is logged. A test showed exactly this.

So the server makes no promise it can't keep:
- It advertises `resources: { listChanged: false }`.
- A listen request is acknowledged without `resourcesListChanged`. The SDK does this automatically from the capability, and a test checks it.
- `onNotesChanged` stays wired in as an empty hook. In step 15 it publishes through a Durable Object that holds the listen streams, so one place owns them.

**Why that's fine for this step:** the notification is only a hint. Every client already calls `resources/list` when it shows the attach menu, so a new note appears there, and a deleted note disappears, on the next list. Claude and ChatGPT don't keep a listen stream open for this today anyway.

## Why prompts are rarely used, and how a skill differs (step 10)

Prompts are still in the spec and not deprecated, but few servers ship them:
- **Who picks it:** a prompt runs only when a person finds and picks it from a menu. Most users never open that menu, and the model can't start a prompt itself.
- **When it loads:** a prompt's text is pasted in once, at the start of a task. It can't be pulled in halfway through a conversation when the model realises it needs it.
- **Across clients:** support is uneven. Some clients show prompts as slash commands, some bury them, and some don't show them at all.

A **skill served over MCP** (step 10, `skill://` resources) is know-how the **model** loads when it decides it needs it. Only its name and description are in context until then, so it costs almost nothing. It works in any client that can read resources, and it can carry longer, structured instructions. That is why skills have taken over the "reusable procedure" job, and why this server keeps exactly one small prompt.

## Tool, resource or prompt? A review of every feature

| Feature | Is | Why | Move it? |
| --- | --- | --- | --- |
| Find or browse notes | Tool (`list_notes`) | The model needs to search and page with arguments it chooses (`tag`, `cursor`) | No |
| Read one note | Tool (`get_note`) **and** resource (`note://{id}`) | Two jobs. The model fetches a note it needs mid-task (tool), while a user deliberately attaches a note as context (resource) | No. Keep both, built on one store function |
| Save a note | Tool (`create_note`) | It has a side effect. Resources are read-only | No |
| Delete a note | Tool (`delete_note`), `destructiveHint` | A side effect that the host should confirm | No |
| Weekly or tag summary | Prompt (`summarize_notes`) | A task the user starts on purpose, with nothing to compute on the server | In step 10, turn it into a skill so the model can use it without the user picking it |
| Notes list in the attach menu | Resource list | The app shows it when attaching | Later: page it once the SDK's list callback receives a cursor; for now it is capped at 100 |

## Run, test and deploy (with yarn)

```bash
cd step-03-resources-and-prompts
yarn install
yarn typecheck
yarn test        # 16 tests: the 7 notes tests plus resources, the prompt and listen behaviour
yarn dev         # http://localhost:8787/mcp
yarn deploy
```

The Worker reuses step 2's `NOTES` KV namespace. Notes are a single shared list until step 4 adds users.

## How to try it in each client

- **claude.ai or Claude Desktop:** add the URL as a custom connector. In a chat, open the **+** menu, choose the connector, and pick a note to attach it as a resource. Pick **Summarize my notes** from the same menu to run the prompt, and enter a tag or leave it empty.
- **ChatGPT (custom MCP server in ChatGPT Plugins):** the tools work. ChatGPT shows MCP resources and prompts differently, or not at all; record what you see.
- **MCP Inspector**, for any client that hides resources or prompts:

  ```bash
  yarn dlx @modelcontextprotocol/inspector
  ```

  Connect to `https://learn-mcp-step-03.mujtabamcp.workers.dev/mcp` (Streamable HTTP). Then use **Resources** (List Templates, List Resources, then read one) and **Prompts** (`summarize_notes`, with and without `tag`).

### What ChatGPT showed

_To fill in after testing: whether ChatGPT listed the note resources and the prompt, and how._

## Clients

- Claude: `claude.png` (a note attached as a resource, and the prompt being run)
- ChatGPT or the Inspector: `chatgpt.png`

## Resources this step shares, and why (free-plan limits)

- **KV:** the notes namespace is shared with step 2, not a new `learn-mcp-step-NN-notes` namespace as the bootcamp asks. Each step's notes are under keys that start with the user, so a note written in one step shows in the other. That is acceptable for practice data, but a client deployment gets its own namespace. KV has no free-plan limit that forces this, so it can be fixed.

The options for each limit are in [docs/costs-and-cleanup.md](../docs/costs-and-cleanup.md).
