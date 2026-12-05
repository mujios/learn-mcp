import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import type { ImportMessage } from "../imports/consumer";
import { IMPORT_HEADER, IMPORT_LIMITS, batchRows, parseImportCsv } from "../imports/csv";
import { type TenantContext, envelopeFor } from "../tenant/context";
import type { TenantDatabase } from "../tenant/router";
import { adminOnly } from "./company";
import { toolError, toolResult } from "./results";
import { handled } from "./sales";
import { inSpan } from "../observability/trace";
import { type Confirmer, confirmationTokenField } from "../security/confirm";
import type { PlanId } from "../billing/plans";
import { costly } from "./billing";

/** At most this many failed rows are spelled out; the rest are counted by reason. */
const FAILURES_SHOWN = 10;
/** Messages per sendBatch call (the API takes up to 100 messages, 256 KB). */
const SEND_CHUNK = 20;

const importIdSchema = z.string().regex(/^imp_[a-z0-9]{12,40}$/, "An import ID like imp_3f9c2a71b0e4d8a6");

const statusSchema = z.object({
  import_id: z.string(),
  status: z.enum(["queued", "done", "refused", "failed"]),
  finished: z.boolean(),
  total_rows: z.number(),
  rows_imported: z.number(),
  rows_failed: z.number(),
  rows_waiting: z.number(),
  refused_reason: z.string().nullable(),
  failures: z.array(z.object({ row: z.number(), order_ref: z.string().nullable(), reason: z.string() })),
  failure_reasons: z.array(z.object({ reason: z.string(), rows: z.number() })),
  created_at: z.string(),
});
type ImportStatus = z.infer<typeof statusSchema>;

function newImportId(): string {
  return `imp_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;
}

/**
 * Background order imports on Cloudflare Queues: the tool queues the work and
 * answers at once; the Worker's queue consumer (src/imports/consumer.ts) does
 * it. Everything is scoped to the caller's company (RLS) and, for status, to
 * the caller's own imports.
 */
export function registerImportTools(server: McpServer, db: TenantDatabase, ctx: TenantContext, confirm: Confirmer): void {
  server.registerTool(
    "bulk_import_orders",
    {
      title: "Import orders from CSV",
      description:
        "Import past orders from CSV text, in the background. The first line must be exactly " +
        `${IMPORT_HEADER.join(",")}; each row is one order line, and rows with the same order_ref ` +
        "make one order (prices are today's catalog prices). Returns an import ID at once; the rows " +
        "are written in the background, and bad rows are reported, not fatal. Check progress with " +
        `get_import_status. At most ${IMPORT_LIMITS.maxRows} rows. Admin only.`,
      inputSchema: z.object({
        csv: z.string().min(1).max(IMPORT_LIMITS.maxCharacters).describe("The CSV text, header first."),
        confirmation_token: confirmationTokenField,
      }),
      // It adds orders and changes nothing that exists; importing twice makes a second import.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    // One import is one heavy job (step 20). Role and CSV are checked before any talk of the plan.
    costly(
      confirm,
      ctx,
      "bulk_import_orders",
      () => 1,
      ({ csv }: { csv: string }) => {
        const parsed = parseImportCsv(csv);
        return `Import ${parsed.ok ? parsed.rows.length : 0} order line(s) from this CSV.`;
      },
      handled("bulk_import_orders", async ({ csv }: { csv: string }, _request: unknown, planId: PlanId) => {
      const parsed = parseImportCsv(csv);
      if (!parsed.ok) return toolError(`${parsed.problem} Nothing was imported.`);

      const importId = newImportId();
      // Recorded first, so the consumer always finds the import it is told about.
      await db.run(
        (query) =>
          query(
            "INSERT INTO imports (org_id, import_id, started_by, total_rows, plan_at_start) VALUES ($1, $2, $3, $4, $5)",
            [ctx.orgId, importId, ctx.userId, parsed.rows.length, planId],
          ),
        { readOnly: false },
      );
      const envelope = envelopeFor(ctx);
      const messages = batchRows(parsed.rows).map(
        (rows): MessageSendRequest<ImportMessage> => ({ body: { envelope, importId, rows } }),
      );
      try {
        for (let i = 0; i < messages.length; i += SEND_CHUNK) {
          const batch = messages.slice(i, i + SEND_CHUNK);
          await inSpan("queue send", { "messaging.destination": "order-imports", "messaging.batch.size": batch.length, "org.id": ctx.orgId }, () =>
            env.ORDER_IMPORTS.sendBatch(batch),
          );
        }
      } catch (error) {
        // Some messages may be on the queue; mark the import failed so nobody waits for it.
        await db.run(
          (query) =>
            query(
              `UPDATE imports SET status = 'failed', refused_reason = $3, finished_at = now()
               WHERE org_id = $1 AND import_id = $2`,
              [ctx.orgId, importId, "The rows couldn't all be queued; import the file again."],
            ),
          { readOnly: false },
        );
        throw error;
      }
      return toolResult(
        `Import ${importId} started: ${parsed.rows.length} row(s) in ${messages.length} batch(es), running in the ` +
          "background. Check it with get_import_status.",
        { import_id: importId, rows: parsed.rows.length, messages: messages.length },
      );
    }),
      ({ csv }: { csv: string }) => {
        if (ctx.role !== "admin") return adminOnly(ctx, "bulk_import_orders").content[0]!.text;
        const parsed = parseImportCsv(csv);
        return parsed.ok ? null : `${parsed.problem} Nothing was imported.`;
      },
    ),
  );

  server.registerTool(
    "get_import_status",
    {
      title: "Check an order import",
      description:
        "Report on one of the user's order imports: rows imported, rows failed (with reasons), " +
        "rows still waiting, and whether it has finished. Leave import_id out for the user's latest import.",
      inputSchema: z.object({ import_id: importIdSchema.optional() }),
      outputSchema: statusSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    handled("get_import_status", async ({ import_id }) => {
      const status = await db.run(async (query): Promise<ImportStatus | null> => {
        // Only the caller's own imports, in the caller's company (RLS + both filters).
        const [found] = await query<{
          import_id: string; status: ImportStatus["status"]; total_rows: number;
          refused_reason: string | null; created_at: string;
        }>(
          `SELECT import_id, status, total_rows, refused_reason,
                  to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at
           FROM imports WHERE org_id = $1 AND started_by = $2 AND ($3::text IS NULL OR import_id = $3)
           ORDER BY created_at DESC LIMIT 1`,
          [ctx.orgId, ctx.userId, import_id ?? null],
        );
        if (found === undefined) return null;
        const [counts] = await query<{ imported: number; failed: number }>(
          `SELECT count(*) FILTER (WHERE status = 'imported')::int AS imported,
                  count(*) FILTER (WHERE status = 'failed')::int AS failed
           FROM import_rows WHERE org_id = $1 AND import_id = $2`,
          [ctx.orgId, found.import_id],
        );
        const failures = await query<{ row: number; order_ref: string | null; reason: string }>(
          `SELECT row_no AS row, order_ref, reason FROM import_rows
           WHERE org_id = $1 AND import_id = $2 AND status = 'failed' ORDER BY row_no LIMIT $3`,
          [ctx.orgId, found.import_id, FAILURES_SHOWN],
        );
        const reasons = await query<{ reason: string; rows: number }>(
          `SELECT reason, count(*)::int AS rows FROM import_rows
           WHERE org_id = $1 AND import_id = $2 AND status = 'failed'
           GROUP BY reason ORDER BY rows DESC, reason LIMIT 10`,
          [ctx.orgId, found.import_id],
        );
        const imported = counts?.imported ?? 0;
        const failed = counts?.failed ?? 0;
        return {
          import_id: found.import_id,
          status: found.status,
          finished: found.status !== "queued",
          total_rows: found.total_rows,
          rows_imported: imported,
          rows_failed: failed,
          rows_waiting: found.status === "queued" ? found.total_rows - imported - failed : 0,
          refused_reason: found.refused_reason,
          failures,
          failure_reasons: reasons,
          created_at: found.created_at,
        };
      });
      if (status === null) {
        return toolError(
          import_id === undefined
            ? "You haven't started any imports. Use bulk_import_orders."
            : `No import ${import_id} of yours in ${ctx.companyName}.`,
        );
      }
      const head =
        status.status === "queued"
          ? `Import ${status.import_id} is running: ${status.rows_imported} imported, ${status.rows_failed} failed, ${status.rows_waiting} waiting.`
          : status.status === "done"
            ? `Import ${status.import_id} finished: ${status.rows_imported} of ${status.total_rows} row(s) imported, ${status.rows_failed} failed.`
            : `Import ${status.import_id} ${status.status}: ${status.refused_reason ?? ""} (${status.rows_imported} row(s) imported before it stopped).`;
      const lines = status.failures.map((f) => `- row ${f.row} (${f.order_ref ?? "?"}): ${f.reason}`);
      const more = status.rows_failed > FAILURES_SHOWN ? `\n…and ${status.rows_failed - FAILURES_SHOWN} more failed row(s).` : "";
      return toolResult(`${head}${lines.length ? `\nFailed rows:\n${lines.join("\n")}${more}` : ""}`, status);
    }),
  );
}
