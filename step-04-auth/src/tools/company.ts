import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Identity } from "../auth/identity";
import { listCompanyMembers } from "../auth/membership";
import { ROLES } from "../auth/options";
import { toolError, toolResult } from "./results";

/** Enough for a small company; paging arrives with the business data in step 6. */
const MEMBERS_MAX = 100;

const roleSchema = z.enum(ROLES);

/** Tools about the caller and their company. Both read only the caller's company. */
export function registerCompanyTools(server: McpServer, db: D1Database, identity: Identity): void {
  server.registerTool(
    "get_current_user",
    {
      title: "Who am I connected as?",
      description:
        "Show which company the user is connected to and their role in it (member or " +
        "admin). Use this when the user asks who they are signed in as, which company " +
        "they are working in, or why they can't do something.",
      inputSchema: z.object({}),
      outputSchema: z.object({ company: z.string(), role: roleSchema }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      const data = { company: identity.companyName, role: identity.role };
      return toolResult(`You are connected to ${data.company} as ${data.role}.`, data);
    },
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List the people in the user's company with their role and when they joined. " +
        "Admin only: for a member it returns a permission error, so only call it when " +
        "the user asks who is in their company.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        company: z.string(),
        members: z.array(
          z.object({ name: z.string(), email: z.string(), role: roleSchema, joinedAt: z.string() }),
        ),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      // The role was read from the database for this request, not from the token.
      if (identity.role !== "admin") {
        return toolError(
          "Forbidden (403): list_company_members needs the admin role in " +
            `${identity.companyName}, and your role is ${identity.role}. ` +
            "Tell the user to ask one of their company's admins.",
        );
      }
      const members = await listCompanyMembers(db, identity.orgId, MEMBERS_MAX);
      const lines = members.map((m) => `${m.name} <${m.email}>: ${m.role}`).join("; ");
      return toolResult(`${identity.companyName} has ${members.length} member(s): ${lines}.`, {
        company: identity.companyName,
        members,
      });
    },
  );
}
