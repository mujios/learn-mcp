import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * A DELIBERATELY BAD tool design, kept only for comparison (see DESIGN.md).
 * It is never registered on the server. Everything wrong with it is on purpose:
 *
 * - a vague name ("notes") that says nothing about what it does;
 * - no description, so the model must guess when and how to call it;
 * - one tool for every action, switched by a free-text "action" string;
 * - loose inputs: any string, no lengths, no enum, nothing required;
 * - no annotations, so the host can't tell a read from a delete;
 * - errors thrown as exceptions, and a plain JSON dump as the only output.
 */
export function registerBadNotesTool(server: McpServer, kv: KVNamespace): void {
  server.registerTool(
    "notes",
    {
      inputSchema: z.object({
        action: z.string().optional(),
        data: z.any(),
      }),
    },
    async ({ action, data }) => {
      if (action === "add") {
        await kv.put(String(Date.now()), JSON.stringify(data));
        return { content: [{ type: "text", text: "ok" }] };
      }
      if (action === "remove") {
        await kv.delete(String(data));
        return { content: [{ type: "text", text: "ok" }] };
      }
      if (action === "get") {
        const all = await kv.list();
        return { content: [{ type: "text", text: JSON.stringify(all) }] };
      }
      throw new Error("bad action");
    },
  );
}
