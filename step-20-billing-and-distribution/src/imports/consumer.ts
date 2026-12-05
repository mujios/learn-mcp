/**
 * The queue consumer for order imports: the same Worker that serves /mcp
 * receives batches of messages from order-imports (and from its dead-letter
 * queue) in its queue() handler.
 *
 * Every message carries the tenant envelope (company, user, request) from the
 * tool call that queued it. The consumer trusts nothing in it on its own:
 *   1. the import must exist IN THAT COMPANY's database and have been started
 *      by THAT user, read under RLS as that company;
 *   2. the user's membership and role are re-checked in D1 right now, before
 *      any write: someone removed or demoted since the import began can't
 *      keep importing (the import is marked refused, with the reason);
 *   3. writes go through the tenant router, so RLS applies as for any tool.
 *
 * Which errors retry: a database or network failure throws, and the message
 * is retried (after a delay), then sent to the dead-letter queue. A bad row
 * is NOT an error: it's recorded as failed, with a reason, and the message is
 * done. A malformed message, or one that names an import its company doesn't
 * have, is acknowledged and logged: retrying would never make it valid.
 */
import { z } from "zod";
import { findMembership } from "../auth/membership";
import { type TenantEnvelope, isTenantEnvelope } from "../tenant/context";
import { databaseFor, findPlacement } from "../tenant/router";
import type { ImportRow } from "./csv";
import { finishIfComplete, importRows, recordRows } from "./process";
import { logLine } from "../security/redact";
import { type PlanId, billingDb, freshPlan, planStillCovers } from "../billing/plans";

export type ImportMessage = { envelope: TenantEnvelope; importId: string; rows: ImportRow[] };

const rowSchema = z.object({
  row_no: z.number().int().positive(),
  order_ref: z.string().max(200),
  order_date: z.string().max(200),
  customer_email: z.string().max(400),
  product: z.string().max(400),
  quantity: z.string().max(100),
});
const messageSchema = z.object({
  envelope: z.custom<TenantEnvelope>(isTenantEnvelope),
  importId: z.string().regex(/^imp_[a-z0-9]{12,40}$/),
  rows: z.array(rowSchema).min(1).max(500),
});

/** Who may import orders: the same rule as the tool (admins). */
const MAY_IMPORT = new Set(["admin"]);
/** Retry delays grow with each attempt: 10 s, 20 s, 30 s. */
const RETRY_DELAY_SECONDS = 10;

/** Structured logs, with secrets removed (src/security/redact.ts). */
const log = logLine;

/**
 * Handles one message. Resolves when the message is finished with (ack);
 * throws only for failures worth retrying.
 */
export async function handleImportMessage(env: Env, message: ImportMessage, deadLettered: boolean): Promise<string> {
  const { envelope, importId } = message;
  const placement = await findPlacement(env, envelope.orgId);
  const db = databaseFor(env, { orgId: envelope.orgId, database: placement.database });

  // Re-checked now, not when the import began: membership and role from D1,
  // and (step 20) the company's plan from Neon, not the cache.
  const [membership, plan] = await Promise.all([
    findMembership(env.AUTH_DB, envelope.userId, envelope.orgId),
    freshPlan(billingDb(env, envelope), envelope.orgId),
  ]);

  return db.run(
    async (query) => {
      const [found] = await query<{ status: string; started_by: string; plan_at_start: PlanId }>(
        "SELECT status, started_by, plan_at_start FROM imports WHERE org_id = $1 AND import_id = $2",
        [envelope.orgId, importId],
      );
      if (found === undefined || found.started_by !== envelope.userId) {
        // Not this company's import, or not this user's: never write anything.
        log("warn", "import message refused: no such import for this company and user", { requestId: envelope.requestId });
        return "ignored";
      }
      if (found.status !== "queued") return `already ${found.status}`;

      const planCovers = planStillCovers(found.plan_at_start, plan);
      if (membership === null || !MAY_IMPORT.has(membership.role) || !planCovers) {
        const reason =
          membership === null
            ? "the person who started it is no longer a member of the company"
            : !MAY_IMPORT.has(membership.role)
              ? `the person who started it is now a ${membership.role}, and only admins may import orders`
              : `the company's plan changed from ${found.plan_at_start} to ${plan.plan_id} after the import was started`;
        await query(
          `UPDATE imports SET status = 'refused', refused_reason = $3, finished_at = now()
           WHERE org_id = $1 AND import_id = $2 AND status = 'queued'`,
          [envelope.orgId, importId, `Stopped: ${reason}.`],
        );
        log("warn", "import refused at run time", { requestId: envelope.requestId, reason });
        return "refused";
      }

      if (deadLettered) {
        // These rows failed every retry: record them as failed so the import can finish.
        await recordRows(
          query,
          envelope.orgId,
          importId,
          message.rows.map((r) => ({
            row_no: r.row_no,
            status: "failed" as const,
            order_ref: r.order_ref.slice(0, 40),
            reason: "couldn't be processed after several attempts; try importing these rows again",
          })),
        );
      } else {
        await importRows(query, { orgId: envelope.orgId, importId, rows: message.rows });
      }
      await finishIfComplete(query, envelope.orgId, importId);
      return deadLettered ? "dead-lettered" : "processed";
    },
    { readOnly: false },
  );
}

/** The queue() handler: one batch from order-imports or its dead-letter queue. */
export async function consumeImports(batch: MessageBatch<unknown>, env: Env): Promise<void> {
  const deadLettered = batch.queue.endsWith("-dlq");
  for (const message of batch.messages) {
    const parsed = messageSchema.safeParse(message.body);
    if (!parsed.success) {
      log("error", "malformed import message dropped", { queue: batch.queue, id: message.id });
      message.ack();
      continue;
    }
    try {
      const outcome = await handleImportMessage(env, parsed.data, deadLettered);
      log("info", "import message", { outcome, requestId: parsed.data.envelope.requestId, rows: parsed.data.rows.length });
      message.ack();
    } catch (error) {
      // A database or network failure: try again later; after the last retry
      // the message goes to the dead-letter queue.
      log("error", "import message failed, will retry", {
        requestId: parsed.data.envelope.requestId,
        attempts: message.attempts,
        error: (error as Error).message,
      });
      message.retry({ delaySeconds: RETRY_DELAY_SECONDS * message.attempts });
    }
  }
}
