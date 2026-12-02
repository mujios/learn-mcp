import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

const DEFAULT_TIMEZONE = "UTC";
const MAX_TIMEZONE_LENGTH = 64;

/** True when the runtime's Intl data knows this IANA zone name. */
function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

export function registerGetTime(server: McpServer): void {
  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Return the current date and time, optionally in a given IANA time zone such as " +
        "'Asia/Karachi' or 'America/New_York'. Use this when the user asks what time or " +
        "date it is somewhere. Defaults to UTC.",
      inputSchema: z.object({
        timezone: z
          .string()
          .trim()
          .min(1)
          .max(MAX_TIMEZONE_LENGTH)
          .optional()
          .describe("An IANA time zone name, for example 'Asia/Karachi'. Omit for UTC."),
      }),
      outputSchema: z.object({
        timezone: z.string(),
        iso: z.string().describe("The current instant in ISO 8601 (UTC)."),
        local: z.string().describe("The current date and time in the requested zone."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ timezone }) => {
      const zone = timezone ?? DEFAULT_TIMEZONE;

      // A recoverable error: tell the model what was wrong and how to fix it,
      // instead of throwing an opaque protocol error.
      if (!isValidTimeZone(zone)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text:
                `"${zone}" is not a valid IANA time zone. Use a name like ` +
                "'Asia/Karachi' or 'Europe/London', or omit the timezone for UTC.",
            },
          ],
        };
      }

      const now = new Date();
      const local = new Intl.DateTimeFormat("en-GB", {
        timeZone: zone,
        dateStyle: "full",
        timeStyle: "long",
      }).format(now);
      const iso = now.toISOString();

      return {
        content: [{ type: "text", text: `It is ${local} in ${zone}.` }],
        structuredContent: { timezone: zone, iso, local },
      };
    },
  );
}
