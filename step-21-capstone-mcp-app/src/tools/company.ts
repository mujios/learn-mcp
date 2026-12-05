import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { getAuth } from "../auth/auth";
import { issueInvitationToken } from "../auth/invitation-token";
import {
  countAdmins,
  findMemberByEmail,
  listCompanyMembers,
  listMyCompanies,
} from "../auth/membership";
import { ROLES } from "../auth/options";
import { CURRENCIES, readSettings, settingsSchema, updateSettings } from "../settings/settings";
import { TIERS, type TenantContext } from "../tenant/context";
import type { TenantDatabase } from "../tenant/router";
import { type Confirmer, confirmationTokenField } from "../security/confirm";
import { toolError, toolResult } from "./results";
import { handled } from "./results";
import { currentPlan } from "../billing/plans";

/** Enough for a small company; a bigger one would page. */
const MEMBERS_MAX = 100;
/** How long an invitation link works. */
const INVITATION_DAYS = 7;

const roleSchema = z.enum(ROLES);
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

/** The 403 a member gets from an admin tool: what's wrong and what to do. */
export function adminOnly(ctx: TenantContext, tool: string) {
  return toolError(
    `Forbidden (403): ${tool} needs the admin role in ${ctx.companyName}, and your role is ` +
      `${ctx.role}. Tell the user to ask one of their company's admins.`,
  );
}

/**
 * Tools about the caller, their companies, their company's settings and its
 * members. All act on the company in the token; none takes a company or user ID.
 */
export function registerCompanyTools(
  server: McpServer,
  authDb: D1Database,
  db: TenantDatabase,
  ctx: TenantContext,
  confirm: Confirmer,
): void {
  server.registerTool(
    "get_current_user",
    {
      title: "Who am I connected as?",
      description:
        "Show which company the user is connected to, their role in it (member or admin) " +
        "and the company's plan tier. Use this when the user asks who they are signed in " +
        "as, which company they are working in, or why they can't do something.",
      inputSchema: z.object({}),
      outputSchema: z.object({ company: z.string(), role: roleSchema, tier: z.enum(TIERS) }),
      annotations: READ_ONLY,
    },
    async () => {
      const data = { company: ctx.companyName, role: ctx.role, tier: ctx.tier };
      return toolResult(`You are connected to ${data.company} as ${data.role} (${data.tier} tier).`, data);
    },
  );

  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "List every company the user belongs to, with their role in each, and which one this " +
        "connection uses. A connection works in ONE company for its whole life: to work in " +
        "another, the user reconnects the app and picks it. No tool switches companies.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        companies: z.array(z.object({ name: z.string(), role: roleSchema, current: z.boolean() })),
      }),
      annotations: READ_ONLY,
    },
    handled("list_my_companies", async () => {
      const companies = (await listMyCompanies(authDb, ctx.userId)).map((c) => ({
        name: c.name,
        role: c.role,
        current: c.id === ctx.orgId,
      }));
      const lines = companies.map((c) => `- ${c.name}: ${c.role}${c.current ? " (this connection)" : ""}`);
      const hint =
        companies.length > 1
          ? "\nTo work in another company, reconnect the app (disconnect and connect again) and choose it on the 'Choose a company' page."
          : "";
      return toolResult(`You belong to ${companies.length} company(ies):\n${lines.join("\n")}${hint}`, {
        companies,
      });
    }),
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
      annotations: READ_ONLY,
    },
    handled("list_company_members", async () => {
      // The role was read from the database for this request, not from the token.
      if (ctx.role !== "admin") return adminOnly(ctx, "list_company_members");
      const members = await listCompanyMembers(authDb, ctx.orgId, MEMBERS_MAX);
      const lines = members.map((m) => `${m.name} <${m.email}>: ${m.role}`).join("; ");
      return toolResult(`${ctx.companyName} has ${members.length} member(s): ${lines}.`, {
        company: ctx.companyName,
        members,
      });
    }),
  );

  server.registerTool(
    "get_company_settings",
    {
      title: "Company settings",
      description:
        "Show the company's rent rules: currency, grace days (how long after the due date rent counts " +
        "as overdue), and how often and how many times unpaid rent is reminded.",
      inputSchema: z.object({}),
      outputSchema: settingsSchema,
      annotations: READ_ONLY,
    },
    handled("get_company_settings", async () => {
      const settings = await readSettings(env.CACHE, db, ctx);
      return toolResult(
`${ctx.companyName}: currency ${settings.currency}; rent is overdue ${settings.grace_days} day(s) after its due date; ` +
          `reminders every ${settings.reminder_every_days} day(s), at most ${settings.max_reminders}.`,
        settings,
      );
    }),
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Change company settings",
      description:
        "Change one or more of the company's settings; fields left out stay as they are. " +
        "Admin only. The user confirms the change (a form asks them to type CHANGE; without " +
        "forms, the first call returns a confirmation_token to send back after they agree).",
      inputSchema: z
        .object({
          currency: z.enum(CURRENCIES).optional(),
          grace_days: z.number().int().min(0).max(30).optional().describe("Days after the due date before rent is overdue."),
          reminder_every_days: z.number().int().min(1).max(30).optional().describe("Days between reminders."),
          max_reminders: z.number().int().min(0).max(10).optional().describe("Most reminders per invoice; 0 turns them off."),
          confirmation_token: confirmationTokenField,
        })
        .refine(
          ({ confirmation_token: _token, ...v }) => Object.values(v).some((x) => x !== undefined),
          "Give at least one setting to change.",
        ),
      // It replaces the old values (destructive), and the same call twice has the same effect.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    confirm.guard(
      "update_company_settings",
      async ({ confirmation_token: _token, ...changes }) => {
        if (ctx.role !== "admin") return { error: adminOnly(ctx, "update_company_settings").content[0]!.text };
        const now = await readSettings(env.CACHE, db, ctx);
        const lines = Object.entries(changes)
          .filter(([, value]) => value !== undefined)
          .map(([key, value]) => `${key} from ${now[key as keyof typeof now]} to ${value}`);
        return { summary: `Change ${ctx.companyName}'s ${lines.join(", ")}.`, word: "CHANGE" };
      },
      handled("update_company_settings", async ({ confirmation_token: _token, ...changes }) => {
      if (ctx.role !== "admin") return adminOnly(ctx, "update_company_settings");
      const settings = await updateSettings(env.CACHE, db, ctx, changes);
      return toolResult(
`Saved. ` + `${ctx.companyName}: currency ${settings.currency}; rent is overdue ${settings.grace_days} day(s) after its due date; ` +
          `reminders every ${settings.reminder_every_days} day(s), at most ${settings.max_reminders}.`,
        settings,
      );
    })),
  );

  server.registerTool(
    "invite_member",
    {
      title: "Invite someone to the company",
      description:
        "Invite a person, by email, to join the user's company as a member or admin. Admin " +
        "only. Returns a link to give them: they open it, sign in with that same email and " +
        "accept. Confirm the email and role with the user first.",
      inputSchema: z.object({
        email: z.email().max(200),
        role: roleSchema.default("member"),
      }),
      outputSchema: z.object({ email: z.string(), role: roleSchema, link: z.string(), expiresAt: z.string() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    handled("invite_member", async ({ email, role }) => {
      if (ctx.role !== "admin") return adminOnly(ctx, "invite_member");
      const address = email.toLowerCase();
      if ((await findMemberByEmail(authDb, ctx.orgId, address)) !== null) {
        return toolError(`${address} is already a member of ${ctx.companyName}. Nothing to do.`);
      }
      // Step 20: members plus open invitations must stay within the plan.
      const plan = await currentPlan(env, ctx);
      const seats = await authDb
        .prepare(
          `SELECT (SELECT count(*) FROM "member" WHERE "organizationId" = ?1)
                 + (SELECT count(*) FROM "invitation" WHERE "organizationId" = ?1 AND "status" = 'pending'
                      AND lower("email") <> ?2) AS n`,
        )
        .bind(ctx.orgId, address)
        .first<{ n: number }>();
      if (Number(seats?.n ?? 0) >= plan.max_members) {
        return toolError(
          `Plan limit reached: the ${plan.name} plan allows ${plan.max_members} members (counting open invitations), ` +
            `and ${ctx.companyName} has ${Number(seats?.n ?? 0)}. Nothing was sent. Upgrade with upgrade_plan, or remove someone first.`,
        );
      }
      // Better Auth's organization plugin owns invitations: we write one in its
      // table, and its accept-invitation endpoint (behind /accept-invite) checks
      // that the person accepting is signed in with this email. Emails aren't
      // verified yet, so the link also carries a secret token (below) that the
      // auth hooks require: having the link, not just the address, is what counts.
      const { adapter } = await getAuth().$context;
      const existing = await adapter.findOne<{ id: string; expiresAt: Date; role: string }>({
        model: "invitation",
        where: [
          { field: "organizationId", value: ctx.orgId },
          { field: "email", value: address },
          { field: "status", value: "pending" },
        ],
      });
      const invitation =
        existing !== null && new Date(existing.expiresAt) > new Date() && existing.role === role
          ? existing
          : await adapter.create<Record<string, unknown>, { id: string; expiresAt: Date }>({
              model: "invitation",
              data: {
                organizationId: ctx.orgId,
                email: address,
                role,
                status: "pending",
                expiresAt: new Date(Date.now() + INVITATION_DAYS * 86_400_000),
                inviterId: ctx.userId,
                createdAt: new Date(),
              },
            });
      // The link's secret: a fresh one every time (an older link stops working).
      const token = await issueInvitationToken(authDb, invitation.id);
      const link =
        `${env.BETTER_AUTH_URL}/accept-invite?id=${encodeURIComponent(invitation.id)}` +
        `&token=${encodeURIComponent(token)}`;
      const expiresAt = new Date(invitation.expiresAt).toISOString();
      return toolResult(
        `Invitation for ${address} to join ${ctx.companyName} as ${role}. Send them this link ` +
          `(it works until ${expiresAt.slice(0, 10)}): ${link}`,
        { email: address, role, link, expiresAt },
      );
    }),
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove someone from the company",
      description:
        "Remove a person, by email, from the user's company. Admin only. They lose access on " +
        "their very next request. You can't remove yourself or the last admin. The user " +
        "confirms by typing the person's email (or, without forms, the first call returns a " +
        "confirmation_token to send back after they agree).",
      inputSchema: z.object({ email: z.email().max(200), confirmation_token: confirmationTokenField }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    confirm.guard(
      "remove_member",
      async ({ email }) => {
        const problem = await removalProblem(email);
        if (typeof problem === "string") return { error: problem };
        return {
          summary: `Remove ${problem.name} <${email.toLowerCase()}> (${problem.role}) from ${ctx.companyName}. They lose access at once.`,
          word: email.toLowerCase(),
        };
      },
      handled("remove_member", async ({ email }) => {
      const address = email.toLowerCase();
      // Checked again now: the confirmation may be minutes old.
      const member = await removalProblem(address);
      if (typeof member === "string") return toolError(member);
      const { adapter } = await getAuth().$context;
      await adapter.delete({
        model: "member",
        where: [
          { field: "organizationId", value: ctx.orgId },
          { field: "userId", value: member.userId },
        ],
      });
      return toolResult(`Removed ${member.name} <${address}> from ${ctx.companyName}. Their access ends now.`, {
        email: address,
        removed: true,
      });
    })),
  );

  /** Why this removal can't happen (a message), or the member to remove. */
  async function removalProblem(email: string) {
    if (ctx.role !== "admin") return adminOnly(ctx, "remove_member").content[0]!.text;
    const address = email.toLowerCase();
    const member = await findMemberByEmail(authDb, ctx.orgId, address);
    if (member === null) return `${address} is not a member of ${ctx.companyName}.`;
    if (member.userId === ctx.userId) return "You can't remove yourself. Ask another admin to do it.";
    if (member.role === "admin" && (await countAdmins(authDb, ctx.orgId)) <= 1) {
      return `${address} is the last admin of ${ctx.companyName}; make someone else admin first.`;
    }
    return member;
  }
}
