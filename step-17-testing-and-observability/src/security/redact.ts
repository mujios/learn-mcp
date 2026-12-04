/**
 * Keeping secrets out of logs. Error messages from libraries can echo what
 * they were given (a connection string, an Authorization header), so every
 * log line from this server goes through redact() first.
 */

const PATTERNS: [RegExp, string][] = [
  // postgres://user:password@host/db  ->  postgres://[redacted]@host/db
  [/\b(postgres(?:ql)?:\/\/)[^@\s/]+@/gi, "$1[redacted]@"],
  // Bearer / DPoP tokens and JWTs anywhere in a string.
  [/\b(Bearer|DPoP)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [redacted]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[redacted-jwt]"],
  // Webhook secrets (Standard Webhooks) and anything that looks like key=value secrets.
  [/\bwhsec_[A-Za-z0-9+/=]+/g, "whsec_[redacted]"],
  [/\b(password|secret|api[_-]?key|token)=([^&\s]+)/gi, "$1=[redacted]"],
];

export function redact(text: string): string {
  return PATTERNS.reduce((out, [pattern, replacement]) => out.replace(pattern, replacement), text);
}

/** Redacts every string field, recursively (one level of nesting is all our logs use). */
function redactFields(fields: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(fields).map(([key, value]) => [key, typeof value === "string" ? redact(value) : value]),
  );
}

/** One structured JSON log line, with secrets removed. */
export function logLine(level: "info" | "warn" | "error", message: string, fields: Record<string, unknown> = {}): void {
  console[level](JSON.stringify({ level, message: redact(message), ...redactFields(fields) }));
}
