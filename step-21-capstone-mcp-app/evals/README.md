# Evals: does the model pick the right tool and screen?

Tests prove the code does the right thing. Evals prove the **model** does the right thing with it: for a real request, it picks the right tool with the right arguments, and so the right screen. That depends on tool names and descriptions, which are prompts. A reworded description can silently stop the model using a tool, so the evals run before every release.

| Eval set | What it checks | How it runs |
| --- | --- | --- |
| `tool-selection.json` | 30 requests from an agency's owner, manager and office staff: portfolio, leases, rent, payments, bank statements, repairs, events, settings, team, plan and audit | `yarn evals` (Claude API), plus the manual pass |
| `dashboard.json` | 10 requests for an overview: which panels the model puts on the portfolio dashboard (it must include the listed ones; extras are fine) | `yarn evals --set dashboard` |

For each request, a set records:
- `tool`: the tool a good model should call;
- `also`: other tools that are just as right;
- `args`: arguments that must be in that call. `argsMatch: "contains"` accepts part of a name; `"includes"` means every listed panel is chosen, in any order.

The widget isn't written into the files. The runner reads it from the server's own `tools/list` (`_meta.ui.resourceUri`), so the results show which screen each request opens.

A case **passes** when the expected tool (or an `also` tool) is among the calls, with the expected arguments. Extra calls are fine.

## Automated run: the Claude API's MCP connector

```bash
yarn evals                            # tool-selection, all 30
yarn evals --set dashboard            # the 10 dashboard requests
yarn evals --only rent-01,ticket-02   # just these
```

It needs these lines in `.env`, which is never committed:

```bash
ANTHROPIC_API_KEY=...
EVAL_SERVER_URL=https://learn-mcp-step-21.<your-subdomain>.workers.dev
EVAL_EMAIL=...       # an account whose company has the demo portfolio
EVAL_PASSWORD=...    # (yarn db:seed:production --email ...)
```

How it works:
- **Read-only sign-in.** The runner signs in through the server's real OAuth flow, asking only for `stockroom:read`. The model may try any tool, but nothing can change: write tools answer "Forbidden (403)", and the call it chose is still recorded. So the write requests (`record_payment`, `void_invoice`, …) are safe to evaluate on live data.
- **Anthropic calls the server.** Each request goes to the Claude API with the server attached through the [MCP connector](https://platform.claude.com/docs/en/agents-and-tools/mcp-connector). The runner only reads which `mcp_tool_use` blocks came back.
- **Results.** `results/claude-api.md` (and `.json`) for the tool-selection set, or `results/dashboard-claude-api.md`. It exits with code 1 below 90%; set `EVAL_MIN_PASS` to change the bar.

## Manual pass: claude.ai, Claude Desktop and ChatGPT

Clients add their own system prompts and choose tools differently, so the same requests are tried **by hand, by a person**, in each client. Follow `manual-pass.md`: a new chat per request, then record the tool called, whether the screen showed, and pass or fail.

## When a case fails

Don't change the test to match the model. Read the tool's description as the model sees it, and ask what in the request pointed elsewhere:
- **Two tools overlap** (`rent_roll` and `portfolio_dashboard`, say). Sharpen the "use it for…, for X use Y" sentences in both.
- **The arguments are wrong.** Improve the argument's `.describe()` text.
- **The request was really ambiguous.** Add the other tool to `also`, and say why in NOTES.md.

Then re-run the failed cases with `--only`, and the whole set before you commit.
