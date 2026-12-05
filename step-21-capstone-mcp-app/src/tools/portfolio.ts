/**
 * The portfolio: properties, units and tenants. Reading is for everyone in
 * the company; adding properties and units is for managers (admins), and a
 * unit counts against the plan's unit limit. Staff can add tenants (they meet them).
 *
 * The company always comes from the verified token (ctx), never from input.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { currentPlan } from "../billing/plans";
import {
  addProperty,
  addRenter,
  addUnit,
  countUnits,
  findPropertyId,
  isUniqueViolation,
  listProperties,
  listRenters,
  listUnits,
} from "../property/portfolio";
import { UNTRUSTED_LABEL, quoteUntrusted } from "../security/untrusted";
import type { TenantContext } from "../tenant/context";
import type { TenantDatabase } from "../tenant/router";
import { adminOnly } from "./company";
import { handled, toolError, toolResult } from "./results";

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const ADDS = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
/** Free text people type: one line, no control characters. */
const plainText = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((s) => !/[\u0000-\u0008\u000b-\u001f\u007f]/.test(s), "No control characters.");

export function registerPortfolioTools(server: McpServer, db: TenantDatabase, ctx: TenantContext): void {
  const orgId = ctx.orgId;

  server.registerTool(
    "list_properties",
    {
      title: "List properties",
      description: "List the company's properties with their number of units and how many are occupied (have an active lease).",
      inputSchema: z.object({}),
      annotations: READ_ONLY,
    },
    handled("list_properties", async () => {
      const properties = await db.run((q) => listProperties(q, orgId));
      if (properties.length === 0) return toolResult(`${ctx.companyName} has no properties yet. Add one with add_property.`, { properties });
      const lines = properties.map((p) => `- ${p.name} (${p.city}, ${p.kind}): ${p.occupied} of ${p.units} units let`);
      return toolResult(`${ctx.companyName}'s properties:\n${lines.join("\n")}`, { properties });
    }),
  );

  server.registerTool(
    "list_units",
    {
      title: "List units",
      description:
        "List units with who rents each one now and for how much. Narrow to one property by part of its name, " +
        "or to vacant units only (for 'what's empty?'). For money owed use rent_roll; for one lease, get_lease.",
      inputSchema: z.object({
        property: plainText(120).optional().describe("Part of a property's name, e.g. 'Gulberg'."),
        vacant_only: z.boolean().default(false),
      }),
      annotations: READ_ONLY,
    },
    handled("list_units", async ({ property, vacant_only }) => {
      const units = await db.run((q) => listUnits(q, orgId, { property, vacantOnly: vacant_only }));
      if (units.length === 0) return toolResult(vacant_only ? "No vacant units." : "No units match.", { units });
      const lines = units.map(
        (u) => `- ${u.property} ${u.label}: ${u.tenant ? `${u.tenant}, ${u.monthly_rent}/month (lease ${u.lease_id})` : `vacant, asking ${u.asking_rent}`}`,
      );
      return toolResult(`${units.length} unit(s):\n${lines.join("\n")}`, { units });
    }),
  );

  server.registerTool(
    "list_tenants",
    {
      title: "List tenants",
      description: "List or search the company's tenants (the people renting) by part of a name or email, with the unit each rents now.",
      inputSchema: z.object({
        search: plainText(120).optional(),
        limit: z.number().int().min(1).max(100).default(25),
      }),
      annotations: READ_ONLY,
    },
    handled("list_tenants", async ({ search, limit }) => {
      const tenants = await db.run((q) => listRenters(q, orgId, search ?? null, limit));
      const lines = tenants.map((t) => `- ${t.full_name}${t.unit ? ` (${t.unit})` : " (no active lease)"}${t.phone ? `, ${t.phone}` : ""}`);
      return toolResult(tenants.length ? `${tenants.length} tenant(s):\n${lines.join("\n")}` : "No tenants match.", { tenants });
    }),
  );

  server.registerTool(
    "add_property",
    {
      title: "Add a property",
      description: "Add a property (a building or plaza) to the portfolio. Managers only. Then add its units with add_unit.",
      inputSchema: z.object({
        name: plainText(120),
        address: plainText(300),
        city: plainText(80),
        kind: z.enum(["residential", "commercial", "mixed"]),
      }),
      annotations: ADDS,
    },
    handled("add_property", async (p) => {
      if (ctx.role !== "admin") return adminOnly(ctx, "add_property");
      try {
        const id = await db.run((q) => addProperty(q, orgId, p), { readOnly: false });
        return toolResult(`Added ${p.name} (${p.city}). Add its units with add_unit.`, { property_id: id, name: p.name });
      } catch (error) {
        if (isUniqueViolation(error)) return toolError(`${ctx.companyName} already has a property called ${p.name}. Use another name.`);
        throw error;
      }
    }),
  );

  server.registerTool(
    "add_unit",
    {
      title: "Add a unit",
      description:
        "Add a unit (flat, shop, office) to one of the company's properties, with its asking rent. Managers only. " +
        "Units count against the plan's unit limit (see get_my_plan).",
      inputSchema: z.object({
        property: plainText(120).describe("The property's exact name."),
        label: plainText(40).describe("The unit's label, e.g. 'A-105' or 'Shop 5'."),
        bedrooms: z.number().int().min(0).max(20).optional(),
        area_sqft: z.number().int().min(1).max(1_000_000).optional(),
        asking_rent: z.number().min(0).max(1_000_000_000),
      }),
      annotations: ADDS,
    },
    handled("add_unit", async (u) => {
      if (ctx.role !== "admin") return adminOnly(ctx, "add_unit");
      const [plan, propertyId, units] = await Promise.all([
        currentPlan(env, ctx),
        db.run((q) => findPropertyId(q, orgId, u.property)),
        db.run((q) => countUnits(q, orgId)),
      ]);
      if (propertyId === null) return toolError(`No property called ${u.property} in ${ctx.companyName}. List them with list_properties.`);
      if (units >= plan.max_units) {
        return toolError(
          `Plan limit reached: the ${plan.name} plan manages up to ${plan.max_units} units and ${ctx.companyName} has ${units}. ` +
            "Nothing was added. Upgrade with upgrade_plan.",
        );
      }
      try {
        const id = await db.run(
          (q) => addUnit(q, orgId, { propertyId, label: u.label, bedrooms: u.bedrooms ?? null, areaSqft: u.area_sqft ?? null, askingRent: u.asking_rent }),
          { readOnly: false },
        );
        return toolResult(`Added unit ${u.label} to ${u.property}, asking ${u.asking_rent}.`, { unit_id: id, label: u.label });
      } catch (error) {
        if (isUniqueViolation(error)) return toolError(`${u.property} already has a unit ${u.label}.`);
        throw error;
      }
    }),
  );

  server.registerTool(
    "add_tenant",
    {
      title: "Add a tenant",
      description:
        "Add a tenant (a person who rents) before creating their lease with create_lease. Notes are free text kept " +
        "with the tenant, shown back as quoted data.",
      inputSchema: z.object({
        full_name: plainText(120),
        email: z.email().max(200).optional(),
        phone: z
          .string()
          .trim()
          .regex(/^\+?[0-9 ()-]{7,20}$/, "A phone number like +92 300 1234567.")
          .optional(),
        notes: plainText(500).optional(),
      }),
      annotations: ADDS,
    },
    handled("add_tenant", async (t) => {
      try {
        const id = await db.run(
          (q) => addRenter(q, orgId, { fullName: t.full_name, email: t.email?.toLowerCase() ?? null, phone: t.phone ?? null, notes: t.notes ?? null }),
          { readOnly: false },
        );
        const note = t.notes ? `\nNotes (${UNTRUSTED_LABEL}): ${quoteUntrusted(t.notes)}` : "";
        return toolResult(`Added ${t.full_name}. Create their lease with create_lease.${note}`, { tenant_id: id, full_name: t.full_name });
      } catch (error) {
        if (isUniqueViolation(error)) return toolError(`A tenant with the email ${t.email} already exists in ${ctx.companyName}.`);
        throw error;
      }
    }),
  );
}
