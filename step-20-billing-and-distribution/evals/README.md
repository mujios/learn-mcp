# Evals

Tests prove the code does the right thing. Evals prove the **model** does the right thing with it: it picks the right tool, with the right arguments, for a real request. That depends on tool names and descriptions, which are prompts. A reworded description can silently stop the model using a tool, so the evals run on every release.

| Eval set | What it checks | How it runs |
| --- | --- | --- |
| `retrieval.json` (step 8) | Search by meaning finds the right policy passage, or abstains | `yarn eval:retrieval` (bge-m3), and in CI with the test embedder |
| `tool-selection.json` (step 17) | The model picks the right tool and arguments, and so the right widget | `yarn evals` (Claude API), plus a manual pass in each client |

## The tool-selection set

`tool-selection.json` holds 30 requests from Stockroom's owner, sales manager and staff. They cover browsing orders, charts, business questions, single orders, drafts, products, policies, reports, events, company settings, the audit log, the schema and imports.

For each request it records:
- `tool`: the tool a good model should call;
- `also`: other tools that are just as right;
- `args`: arguments that must be in that call. With `argsMatch: "contains"`, part of a name is enough.

The widget isn't written into the file. The runner reads it from the server's own `tools/list` (`_meta.ui.resourceUri`), so the results show which screen each request opens.

A case **passes** when the expected tool (or an `also` tool) is among the calls, with the expected arguments. Extra calls are fine: a model that checks `get_current_user` first still passes.

### Automated run: the Claude API

```bash
yarn evals                          # all 30
yarn evals --only chart-01,policy-01
```

It needs these lines in `.env`, which is never committed:

```bash
ANTHROPIC_API_KEY=...                 # or run `ant auth login` once instead
EVAL_SERVER_URL=https://learn-mcp-step-20.<your-subdomain>.workers.dev
EVAL_EMAIL=...                        # an account on that server with sales data
EVAL_PASSWORD=...                     # (yarn db:seed:production --email ...)
```

How it works:
- **Read-only sign-in.** The runner signs in through the server's real OAuth flow asking only for `stockroom:read`. The model can try any tool, but nothing it does can change data: write tools answer "Forbidden (403)", and the call it chose is still recorded.
- **Anthropic calls the server.** Each request goes to `claude-opus-5-5` with the server attached through the [MCP connector](https://platform.claude.com/docs/en/agents-and-tools/mcp-connector). Anthropic calls the server itself; the runner only reads which `mcp_tool_use` blocks came back.
- **Results.** It writes `results/claude-api.md` and `results/claude-api.json`, and exits with code 1 if fewer than 90% pass. Set `EVAL_MIN_PASS` to change the bar.
- **Cost.** It costs a little per run: 30 requests, each carrying the server's ~35 tool definitions. Run it before a release, not on every push.

### Manual pass: claude.ai, Claude Desktop and ChatGPT

Clients add their own system prompts and choose tools differently, so the same requests are also tried by hand:
1. Connect the deployed server in each client.
2. Paste each request from `manual-pass.md` into a fresh chat.
3. Write down the tool the client called and whether its widget showed.

Record pass or fail per client in `manual-pass.md`.

### When a case fails

Don't change the test to match the model. Read the tool's description as the model sees it, and ask what in the request pointed elsewhere:
- **Two tools overlap** (`list_orders` and `get_sales_summary`, say). Sharpen the "use it when…, use X instead when…" sentences in both.
- **The arguments are wrong.** Improve the argument's `.describe()` text or its example.
- **The request was really ambiguous.** Add the other tool to `also`, and say why in your notes.

Then re-run the failed cases with `--only`, and the whole set before you commit.
