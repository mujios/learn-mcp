# Step 00: Readiness check results

## Tool versions (checked 2 December 2026)

| Tool | Version |
| --- | --- |
| Node.js | v25.9.0 (24 or later is required) |
| npm | 11.19.0 |
| yarn | 1.22.22 (I use yarn instead of npm for this bootcamp) |
| git | 2.56.1.windows.1 |
| wrangler (`npx wrangler --version`) | 4.170.0 |

Accounts are ready: Claude (paid plan), Cloudflare (Wrangler logged in), Neon, and ChatGPT with custom MCP servers.

## The seven checks

| Check | Passed? | What I read |
| --- | --- | --- |
| 1. Git and GitHub | Yes | Nothing needed |
| 2. The terminal | Yes | Nothing needed |
| 3. Reading TypeScript | Yes | Nothing needed |
| 4. HTTP, JSON and APIs | Yes | Nothing needed |
| 5. SQL basics | Yes | Nothing needed |
| 6. Keeping secrets safe | Yes | Nothing needed |
| 7. Working with Claude in a Claude project | Yes | Nothing needed (I build in Claude Code in VS Code, with the same "never commit or push" rule) |

## Notes

- Secrets stay in git-ignored files (`.dev.vars`, `.env`). Only `.dev.vars.example` or `.env.example` with placeholders is committed.
