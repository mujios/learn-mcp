/**
 * The audit log: one row per tool call in Neon (audit_log, row-level
 * security like every company table), plus one structured log line.
 *
 * It records WHO (user ID), WHICH tool, WHEN, HOW it ended and the request
 * ID. Never the arguments or the result: they can hold personal data
 * (customer emails, notes) and secrets someone pasted by mistake.
 */
import type { TenantContext } from "../tenant/context";
import type { TenantDatabase } from "../tenant/router";
import { logLine } from "./redact";

export type AuditOutcome = "ok" | "error" | "refused" | "confirmation_requested";

export type AuditEntry = {
  at: string;
  user_id: string;
  tool: string;
  outcome: AuditOutcome;
  request_id: string;
  duration_ms: number;
};

/** Writes one entry; failures are logged, never thrown (an audit hiccup mustn't fail the call). */
export async function recordAudit(
  db: TenantDatabase,
  ctx: Pick<TenantContext, "orgId" | "userId" | "requestId">,
  tool: string,
  outcome: AuditOutcome,
  durationMs: number,
): Promise<void> {
  logLine("info", "tool call", { orgId: ctx.orgId, userId: ctx.userId, tool, outcome, durationMs, requestId: ctx.requestId });
  try {
    await db.run(
      (query) =>
        query(
          `INSERT INTO audit_log (org_id, user_id, tool, outcome, request_id, duration_ms)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [ctx.orgId, ctx.userId, tool, outcome, ctx.requestId, Math.max(0, Math.round(durationMs))],
        ),
      { readOnly: false },
    );
  } catch (error) {
    logLine("error", "audit write failed", { tool, requestId: ctx.requestId, error: (error as Error).message });
  }
}

/** The company's latest entries, newest first. */
export async function recentAudit(db: TenantDatabase, orgId: string, limit: number, tool: string | null): Promise<AuditEntry[]> {
  return db.run((query) =>
    query<AuditEntry>(
      `SELECT to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS at, user_id, tool, outcome, request_id, duration_ms
       FROM audit_log
       WHERE org_id = $1 AND ($3::text IS NULL OR tool = $3)
       ORDER BY audit_id DESC LIMIT $2`,
      [orgId, limit, tool],
    ),
  );
}
