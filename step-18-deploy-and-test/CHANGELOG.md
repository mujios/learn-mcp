# Changelog

Stockroom sales server. Versions follow `MAJOR.MINOR.PATCH`; see RELEASE.md.

## 18.0.1 (step 18, practice release)

- No behaviour change: the version only. Released as a canary to practise the release and a rollback (NOTES.md, "Practice rollback").

## 18.0.0 (step 18)

- Staging and production environments, each with its own sign-in database, Neon branch, cache, queues, Workflow, rate limit and secrets.
- Release pipeline:
  - tests on every push;
  - automatic staging deploy;
  - a gate on live isolation and evals;
  - an approved production canary (10%, checks pinned to the new version, then 100%) with automatic rollback.
- `yarn check:live`: the live tenant-isolation check.
- `yarn evals` shares the OAuth client with it.
- Database scripts take `--staging` as well as `--production`.
- No tool changes. Clients see version 18.0.0; nothing to reconnect.

## 17 (step 17; the server still reported 16.0.0)

- CI on every push.
- Tool-selection evals.
- One structured log line per tool call, custom trace spans, Workers Logs and traces.

## 16.0.0 (step 16)

- Permissions (scopes) and typed confirmations for destructive tools.
- Untrusted data shown as quoted text.
- An audit log, and a per-user request limit.
- **Clients must reconnect** to approve the new permissions.
