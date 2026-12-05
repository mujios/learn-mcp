/**
 * Bank statement imports on Cloudflare Queues: the tool checks the CSV,
 * records the import, queues the rows in batches and answers at once; the
 * Worker's queue consumer (src/imports/consumer.ts) matches each row to an
 * open rent invoice and records the payment. get_import_status reports the
 * caller's own imports: matched, unmatched (with why), duplicates, failures.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import type { PlanId } from "../billing/plans";
import type { ImportMessage } from "../imports/consumer";
import { IMPORT_HEADER, IMPORT_LIMITS, batchRows, parseStatementCsv } from "../imports/csv";
import { inSpan } from "../observability/trace";
import { type Confirmer, confirmationTokenField } from "../security/confirm";
import { type TenantContext, envelopeFor } from "../tenant/context";
import type { TenantDatabase } from "../tenant/router";
import { costly } from "./billing";
import { adminOnly } from "./company";
import { handled, toolError, toolResult } from "./results";

/** Queue sendBatch takes at most 100 messages per call. */
const SEND_CHUNK = 100;
const importIdSchema = z.string().regex(/^imp_[a-z0-9]{12,40}$/, "An import ID like imp_3f9c2a71b0e4d8a6");
const newImportId = () => `imp_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;

export function registerImportTools(server: McpServer, db: TenantDatabase, ctx: TenantContext, confirm: Confirmer): void {
  server.registerTool(
    "import_bank_statement",
    {
      title: "Import a bank statement",
      description:
        `Match rent payments from a bank statement CSV, in the background. The first line must be exactly ${IMPORT_HEADER.join(",")}; ` +
        "one row per money-in transaction. Each row is matched to an open rent invoice (by INV-<number> in the " +
        "description, or by the tenant's name or unit with the exact balance) and recorded as a payment; anything " +
        "unclear is reported, not guessed. A bank reference is recorded once, so importing twice is safe. Returns an " +
        `import ID at once; check it with get_import_status. At most ${IMPORT_LIMITS.maxRows} rows. Managers only.`,
      inputSchema: z.object({
        csv: z.string().min(1).max(IMPORT_LIMITS.maxCharacters).describe("The statement CSV text, header first."),
        confirmation_token: confirmationTokenField,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    // One import is one heavy job (step 20). Role and CSV are checked before any talk of the plan.
    costly(
      confirm,
      ctx,
      "import_bank_statement",
      () => 1,
      ({ csv }: { csv: string }) => {
        const parsed = parseStatementCsv(csv);
        return `Import ${parsed.ok ? parsed.rows.length : 0} bank transaction(s).`;
      },
      handled("import_bank_statement", async ({ csv }: { csv: string }, _request: unknown, planId: PlanId) => {
        const parsed = parseStatementCsv(csv);
        if (!parsed.ok) return toolError(`${parsed.problem} Nothing was imported.`);
        const importId = newImportId();
        // Recorded first, so the consumer always finds the import it is told about.
        await db.run(
          (q) =>
            q("INSERT INTO imports (org_id, import_id, started_by, total_rows, plan_at_start) VALUES ($1, $2, $3, $4, $5)", [
              ctx.orgId, importId, ctx.userId, parsed.rows.length, planId,
            ]),
          { readOnly: false },
        );
        const envelope = envelopeFor(ctx);
        const messages = batchRows(parsed.rows).map((rows): MessageSendRequest<ImportMessage> => ({ body: { envelope, importId, rows } }));
        try {
          for (let i = 0; i < messages.length; i += SEND_CHUNK) {
            const batch = messages.slice(i, i + SEND_CHUNK);
            await inSpan("queue send", { "messaging.destination": "bank-imports", "messaging.batch.size": batch.length, "org.id": ctx.orgId }, () =>
              env.BANK_IMPORTS.sendBatch(batch),
            );
          }
        } catch (error) {
          await db.run(
            (q) =>
              q(`UPDATE imports SET status = 'failed', refused_reason = $3, finished_at = now() WHERE org_id = $1 AND import_id = $2`, [
                ctx.orgId, importId, "The rows couldn't all be queued; import the statement again (it's safe).",
              ]),
            { readOnly: false },
          );
          throw error;
        }
        return toolResult(
          `Import ${importId} started: ${parsed.rows.length} transaction(s), matching in the background. Check it with get_import_status.`,
          { import_id: importId, rows: parsed.rows.length },
        );
      }),
      ({ csv }: { csv: string }) => {
        if (ctx.role !== "admin") return adminOnly(ctx, "import_bank_statement").content[0]!.text;
        const parsed = parseStatementCsv(csv);
        return parsed.ok ? null : `${parsed.problem} Nothing was imported.`;
      },
    ),
  );

  server.registerTool(
    "get_import_status",
    {
      title: "Check a bank statement import",
      description:
        "Show how one of your bank statement imports went: matched payments, unmatched rows (and why), duplicates " +
        "and failures. Leave import_id out for your latest import.",
      inputSchema: z.object({ import_id: importIdSchema.optional() }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    handled("get_import_status", async ({ import_id }) => {
      const status = await db.run(async (q) => {
        // Only the caller's own imports, in the caller's company (RLS + both filters).
        const [found] = await q<{ import_id: string; status: string; total_rows: number; refused_reason: string | null; created_at: string }>(
          `SELECT import_id, status, total_rows, refused_reason,
                  to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at
           FROM imports WHERE org_id = $1 AND started_by = $2 AND ($3::text IS NULL OR import_id = $3)
           ORDER BY created_at DESC LIMIT 1`,
          [ctx.orgId, ctx.userId, import_id ?? null],
        );
        if (found === undefined) return null;
        const rows = await q<{ row_no: number; status: string; reference: string | null; invoice_id: number | null; reason: string | null }>(
          `SELECT row_no, status, reference, invoice_id::int, reason FROM import_rows WHERE org_id = $1 AND import_id = $2 ORDER BY row_no`,
          [ctx.orgId, found.import_id],
        );
        return { ...found, rows };
      });
      if (status === null) {
        return toolError(import_id === undefined ? "You haven't started any imports." : `No import ${import_id} of yours in ${ctx.companyName}.`);
      }
      const count = (s: string) => status.rows.filter((r) => r.status === s).length;
      const problems = status.rows.filter((r) => r.status !== "matched").slice(0, 20);
      return toolResult(
        `Import ${status.import_id}: ${status.status}${status.refused_reason ? ` (${status.refused_reason})` : ""}. ` +
          `${count("matched")} matched, ${count("unmatched")} unmatched, ${count("duplicate")} duplicate, ${count("failed")} failed, of ${status.total_rows}.` +
          (problems.length ? `\nTo check by hand:\n${problems.map((r) => `- row ${r.row_no} (${r.reference ?? "no ref"}): ${r.status}, ${r.reason}`).join("\n")}` : ""),
        {
          import_id: status.import_id,
          status: status.status,
          total_rows: status.total_rows,
          matched: count("matched"),
          unmatched: count("unmatched"),
          duplicate: count("duplicate"),
          failed: count("failed"),
          problems,
        },
      );
    }),
  );
}
