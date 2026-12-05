#!/usr/bin/env bash
# The architecture check (book lesson 15.10, "architecture is the control"):
# fails if a change crosses one of the server's boundaries in ARCHITECTURE.md.
# CI runs it on every push; run it yourself with `yarn check:architecture`.
# Each rule prints PASS or FAIL with the offending files; exit 1 on any FAIL.
set -u
cd "$(dirname "$0")/.."

failed=0
rule() { # rule <number> <description> <offending lines, empty when fine>
  if [ -z "$3" ]; then
    echo "PASS $1 $2"
  else
    echo "FAIL $1 $2"
    echo "$3" | sed 's/^/       /'
    failed=1
  fi
}
# Code lines only: drop comment lines, so a rule can't trip on its own explanation.
code() { grep -rnE "$1" "${@:2}" 2>/dev/null | grep -vE '^[^:]+:[0-9]+:\s*(\*|//|/\*)' || true; }

# 1. Only the database module talks to Postgres.
rule 1 "only src/db/postgres.ts imports the database driver (pg)" \
  "$(code 'from "pg"|require\("pg"\)' src | grep -v '^src/db/postgres.ts:')"

# 2. Only the tenant module sets the tenant.
rule 2 "only src/db/tenant.ts sets app.tenant_id (set_config)" \
  "$(code 'set_config|app\.tenant_id' src | grep -v '^src/db/tenant.ts:')"

# 3. Transactions are opened by the database layer. The one exception is the
#    Stripe webhook, which has no company yet: it calls the two definer lookups.
rule 3 "only src/db/ opens transactions (exception: src/billing/webhook.ts)" \
  "$(code 'withTransaction\(|"BEGIN"' src | grep -vE '^src/db/|^src/billing/webhook.ts:')"

# 4. No tool input takes a company or a person: they come from the verified token.
offending=""
for f in src/tools/*.ts; do
  # Only the text of each inputSchema: from "inputSchema:" to the next
  # outputSchema / annotations / _meta, whether on one line or many.
  hits=$(awk '
    {
      line = $0
      if (line ~ /inputSchema:/) { inside = 1; sub(/.*inputSchema:/, "", line) }
      if (!inside) next
      if (match(line, /(outputSchema|annotations|_meta):/)) { line = substr(line, 1, RSTART - 1); inside = 0 }
      if (line ~ /(org_?id|orgId|user_?id|userId|tenant_?id|company_?id)[[:space:]]*:/) print FILENAME ":" FNR ": " $0
    }
  ' "$f")
  [ -n "$hits" ] && offending+="$hits"$'\n'
done
rule 4 "no tool input schema takes a company or user ID" "$(echo -n "$offending" | sed '/^$/d')"

# 5. Durable Objects are named only through the tenant helpers.
rule 5 "Durable Objects are named only through tenantObjectName / companyObjectName" \
  "$(code 'getByName\(|idFromName\(' src | grep -vE 'tenantObjectName\(|companyObjectName\(')"

# 6. Logs go through the redacting logger, never console directly.
rule 6 "only src/security/redact.ts writes to the console (logLine redacts secrets)" \
  "$(code 'console\.(log|info|warn|error|debug)' src | grep -v '^src/security/redact.ts:')"

# 7. Widgets hold no server code: from src/ they import types only.
rule 7 "widgets import only types from src/ (import type ... from a src/**/types module)" \
  "$(code 'from "\.\./\.\./src/' widgets | grep -vE 'import type .* from "\.\./\.\./src/[a-z/]+/types"')"

# 8. The bootcamp's stack: no McpAgent, no MCP SDK v1, no client-only APIs.
rule 8 "no McpAgent, no @modelcontextprotocol/sdk (v1), no window.openai" \
  "$(code 'McpAgent|@modelcontextprotocol/sdk|window\.openai' src widgets)"

exit $failed
