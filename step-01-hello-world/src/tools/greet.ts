import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

const MAX_NAME_LENGTH = 100;

export function registerGreet(server: McpServer): void {
  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description:
        "Return a short, friendly greeting for one person by name. Use this when the user " +
        "asks you to greet, welcome or say hello to someone.",
      inputSchema: z.object({
        name: z
          .string()
          .trim()
          .min(1)
          .max(MAX_NAME_LENGTH)
          .describe("The name of the person to greet, for example 'Ayesha'."),
      }),
      outputSchema: z.object({
        greeting: z.string().describe("The greeting text."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! Welcome to Stockroom.`;
      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { greeting },
      };
    },
  );
}
