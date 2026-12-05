# Observability: where to look when something breaks

The server tells you what it did in four places. Each answers a different question:

| Question | Where | What you'll find |
| --- | --- | --- |
| What happened on that call? | **Workers Logs** | One JSON line per tool call, plus warnings and errors |
| Where did the time go? | **Traces** | One trace per request, with a span for the tool, each Postgres transaction, queue send and Workflow call |
| Is the server healthy overall? | **Metrics** | Requests, errors, CPU time and wall time per minute |
| Who did what, for which company? | **The audit log** (Neon) | One row per tool call, kept and shown to the company's admins |

All four carry **IDs, timing and outcomes only**. They never contain tool arguments, results, tenants' names, emails or phone numbers, ticket descriptions, bank statement rows, tokens or connection strings. The log helper (`src/security/redact.ts`) also strips anything that looks like a secret, in case one slips into an error message. `test/observability.test.ts` and `test/security.test.ts` prove both.

## Workers Logs

**Cloudflare dashboard:** Workers & Pages, then **learn-mcp-step-21**, then **Observability**, then **Logs**. Logs are switched on in `wrangler.jsonc` (`observability.logs`), and every line is JSON, so you can filter on its fields.

Every tool call writes exactly one line (`src/security/guard.ts`):

```json
{ "level": "info", "message": "tool call", "tool": "rent_roll", "orgId": "…", "userId": "…",
  "requestId": "…", "durationMs": 182, "outcome": "ok", "errorType": null }
```

`outcome` is one of:
- `ok`
- `error`
- `refused`
- `confirmation_requested`

`errorType` names *why* a call failed, without the message text:

| `errorType` | Meaning | Usually |
| --- | --- | --- |
| `null` | It worked | |
| `forbidden` | The connection lacks the tool's permission | The user connected before step 16's scopes; they must reconnect |
| `rate_limited` | Over 20 writes a minute | A loop in the model, or a script |
| `refused` | A confirmation was wrong, expired, replayed or someone else's | Expected now and then; a burst from one user is worth a look |
| `tool_error` | The tool answered with an error it explains | Bad input: an unknown unit, lease or invoice, or a payment over the balance |
| `exception:<Class>` | The code threw | **A bug.** Look at the trace and the error line next to it |

Useful filters:
- `errorType` starts with `exception:`. These are bugs: start here.
- `level = "warn"` or `level = "error"`. These cover tool errors, exceptions, a failed audit write ("audit write failed"), a lost event ("event not queued") and database connection errors.
- `orgId = "<id>"`, for "a customer says it isn't working". Their calls, newest first.
- `tool = "<name>"`, then sort by `durationMs`, to find the slow calls of one tool.

**Live, from your machine:** `npx wrangler tail learn-mcp-step-21 --format json` streams the same lines while you reproduce a problem.

## Traces

**Cloudflare dashboard:** **learn-mcp-step-21**, then **Observability**, then **Traces**. Traces are switched on in `wrangler.jsonc` (`observability.traces`), and every request is sampled (`head_sampling_rate: 1`). Lower the rate when traffic grows.

Cloudflare traces every request and binding call by itself (KV, D1, Durable Objects, Queues, Workflows, outbound fetch). The custom spans in `src/observability/trace.ts` add what it can't see:

| Span | Attributes | Where |
| --- | --- | --- |
| `tool <name>` | `mcp.tool`, `org.id`, `user.id`, `request.id` | Around every tool call (the guard) |
| `postgres transaction` | `db.system`, `db.namespace` (shared or a dedicated database), `org.id`, `db.read_only` | Every transaction through the tenant router |
| `queue send` | `messaging.destination`, `messaging.batch.size`, `org.id` | Events, bank statement imports, webhook fan-out |

A failed span carries `error.type`. To follow one slow call:
1. Find its line in the logs.
2. Search traces for its `request.id`.
3. The `tool …` span shows whether the time went to Postgres, to the user's or company's Durable Object (rate limit, plan usage) or to starting reminder runs.

## Metrics

**learn-mcp-step-21**, then **Metrics**. It shows:
- requests and errors (5xx) per minute;
- CPU time and wall time (median and p99);
- invocation status.

A rise in errors with no matching `exception:` log lines usually means 401s or 429s. Those are clients without a valid token, or someone over the 120 requests a minute limit (step 16).

Also check:
- **Queues:** each queue's backlog and its dead-letter queue. A growing `learn-mcp-step-21-bank-imports-dlq` means statement imports are failing repeatedly.
- **Workflows:** run `npx wrangler workflows instances list learn-mcp-step-21-rent-reminders` to see each reminder run's status (each is also a `rent_reminders` row, shown by `get_reminder_status`).

## The audit log

Admins read it through the `list_audit_log` tool (in Claude or ChatGPT: "show me the audit log"). It holds the same fields as the log line, in Neon, under row-level security, so each company sees only its own rows. Logs expire; the audit log stays. Use it for "who voided that invoice?". Use the logs and traces for "why was it slow?".

## A short runbook

| Symptom | Look at |
| --- | --- |
| "It says Forbidden (403)" | Logs, `errorType = forbidden`. The user must reconnect the app and approve the permission. |
| "It never finished my bank import" | Logs for that `orgId`, then the bank-imports queue and its DLQ, then `get_import_status` |
| "The tenant wasn't reminded" | `get_reminder_status` for the invoice, then the Workflow instance list. A run stops with its reason if the invoice was paid or voided, or the plan was cancelled |
| "It's slow" | Traces, sorted by duration. Check how many `postgres transaction` spans a call has, and their length |
| "Something went wrong" (no detail) | Logs, `errorType` starts with `exception:`. Then the trace of the same `request.id` |
| "Who voided this invoice?" | `list_audit_log` (admins), filtered to `void_invoice` |
