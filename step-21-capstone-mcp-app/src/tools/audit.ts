import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { recentAudit } from "../security/audit";
import type { TenantContext } from "../tenant/context";
import type { TenantDatabase } from "../tenant/router";
import { adminOnly } from "./company";
import { toolResult } from "./results";
import { handled } from "./results";

const LIMIT_DEFAULT = 20;
const LIMIT_MAX = 100;

/**
 * list_audit_log: who called which tool in this company, when, and how it
 * ended (ok, error, refused, confirmation_requested). Admin only. It shows
 * user IDs, never arguments or results.
 */
export function registerAuditTools(server: McpServer, db: TenantDatabase, ctx: TenantContext): void {
  server.registerTool(
    "list_audit_log",
    {
      title: "Audit log",
      description:
        "The company's most recent tool calls, newest first: when, which user ID, which tool and how it " +
        "ended (ok, error, refused, confirmation_requested). Admin only. Use it when an admin asks " +
        "who did what, or to check a refused or failed action.",
      inputSchema: z.object({
        tool: z.string().regex(/^[a-z_]{1,64}$/).optional().describe("Only this tool's calls."),
        limit: z.number().int().min(1).max(LIMIT_MAX).default(LIMIT_DEFAULT),
      }),
      outputSchema: z.object({
        entries: z.array(
          z.object({
            at: z.string(),
            user_id: z.string(),
            tool: z.string(),
            outcome: z.string(),
            request_id: z.string(),
            duration_ms: z.number(),
          }),
        ),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    handled("list_audit_log", async ({ tool, limit }) => {
      // The role was read from the database for this request, not from the token.
      if (ctx.role !== "admin") return adminOnly(ctx, "list_audit_log");
      const entries = await recentAudit(db, ctx.orgId, limit, tool ?? null);
      const lines = entries.map((e) => `- ${e.at} ${e.tool} by ${e.user_id}: ${e.outcome} (${e.duration_ms} ms)`);
      return toolResult(
        entries.length ? `${ctx.companyName}'s latest tool calls:\n${lines.join("\n")}` : `${ctx.companyName} has no audited calls yet.`,
        { entries },
      );
    }),
  );
}
