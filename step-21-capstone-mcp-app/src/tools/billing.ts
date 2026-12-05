/**
 * Billing tools (step 20).
 *
 *   get_my_plan    read-only: the company's plan, this month's usage, the
 *                  limits, and what the bigger plans add. Comes with the
 *                  plan widget. No checkout inside it: paying happens on
 *                  Stripe's page, never in a widget or the chat.
 *   upgrade_plan   admins only: creates a Stripe Checkout session for the
 *                  company on the server, then asks the client to OPEN it
 *                  (URL-mode elicitation), or returns the link for clients
 *                  without that. The plan changes only when Stripe's
 *                  webhook says the payment went through.
 *
 * costly(): wraps a tool that starts heavy work (reports, imports): checks
 * the company's heavy-job allowance, asks the user to confirm when the work
 * uses a large share of it (form-mode elicitation, the step 16 helper), then
 * spends it atomically in the company's usage Durable Object.
 */
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { type McpServer, type ServerContext, inputRequired, inputResponse } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { HEAVY_JOB } from "../billing/catalog";
import { type PlanId, billingDb, currentPlan, listPlans } from "../billing/plans";
import { StripeConfigError } from "../billing/stripe";
import { heavyAdvice, heavyLimitReached, meterFor, pricingUrl, refundHeavyJobs, resetsOn, spendHeavyJobs, startCheckout } from "../billing/usage";
import { monthOf } from "../billing/usage-meter";
import { type ConfirmState, type Confirmer, CONFIRM_TTL_SECONDS, clientCanOpenUrl, confirmationTokenField, hashArgs } from "../security/confirm";
import type { TenantContext } from "../tenant/context";
import { WIDGET_URIS } from "../widgets/resources";
import { adminOnly } from "./company";
import { databaseFor } from "../tenant/router";
import { toolError, toolResult } from "./results";
import { handled } from "./results";

/** At or above this share of the month's heavy jobs, the user confirms first. */
export const LARGE_SHARE = 0.25;
const CHECKOUT_KEY = "checkout";

type Args = Record<string, unknown> & { confirmation_token?: string };

/**
 * Wraps a tool that starts heavy work. `units` says how many heavy jobs the
 * call uses; `describe` says what it will start. The body receives the plan
 * the work starts on, to record with it (a cancellation stops it later).
 */
export function costly<A extends Args, R>(
  confirm: Confirmer,
  ctx: TenantContext,
  tool: string,
  units: (args: A) => number,
  describe: (args: A) => string,
  body: (args: A, request: ServerContext, planId: PlanId) => Promise<R>,
  /** Refusals that come before any talk of the plan (wrong role, bad input): text, or null to go on. */
  precheck: (args: A) => string | null = () => null,
) {
  return confirm.guard<A, R | ReturnType<typeof toolError>>(
    tool,
    async (args) => {
      const refused = precheck(args);
      if (refused !== null) return { error: refused };
      const needed = units(args);
      const plan = await currentPlan(env, ctx);
      const used = (await meterFor(env, ctx).usage(monthOf(new Date()))).heavy_jobs;
      const left = Math.max(0, plan.monthly_heavy_jobs - used);
      if (needed > left) {
        return { error: heavyLimitReached(ctx, { plan, check: { allowed: false, used, limit: plan.monthly_heavy_jobs } }, needed, await heavyAdvice(env, ctx, plan)).content[0]!.text };
      }
      const share = needed / Math.max(1, plan.monthly_heavy_jobs);
      if (share < LARGE_SHARE && needed < left) return { proceed: true };
      return {
        summary:
          `${describe(args)} It uses ${needed} of the ${plan.name} plan's ${plan.monthly_heavy_jobs} heavy jobs this month ` +
          `(${Math.round(share * 100)}%), leaving ${left - needed} until ${resetsOn(new Date())}.`,
        word: "USE",
      };
    },
    async (args, request) => {
      const needed = units(args);
      // Spent atomically in the company's Durable Object: two calls racing for the last job can't both win.
      const spend = await spendHeavyJobs(env, ctx, needed);
      if (!spend.check.allowed) return heavyLimitReached(ctx, spend, needed, await heavyAdvice(env, ctx, spend.plan));
      try {
        const result = await body(args, request, spend.plan.plan_id);
        if ((result as { isError?: boolean } | undefined)?.isError === true) await refundHeavyJobs(env, ctx, needed);
        return result;
      } catch (error) {
        await refundHeavyJobs(env, ctx, needed);
        throw error;
      }
    },
    "spend",
  );
}

async function unitsOf(ctx: TenantContext): Promise<number> {
  const db = databaseFor(env, ctx);
  const [row] = await db.run((q) => q<{ n: number }>("SELECT count(*)::int AS n FROM units WHERE org_id = $1", [ctx.orgId]));
  return row?.n ?? 0;
}

async function membersOf(ctx: TenantContext): Promise<number> {
  const row = await env.AUTH_DB.prepare('SELECT count(*) AS n FROM "member" WHERE "organizationId" = ?').bind(ctx.orgId).first<{ n: number }>();
  return Number(row?.n ?? 0);
}

export function registerBillingTools(server: McpServer, ctx: TenantContext, confirm: Confirmer): void {
  const db = billingDb(env, ctx);

  registerAppTool(
    server,
    "get_my_plan",
    {
      title: "My plan and usage",
      description:
        "Show the company's plan, how much of this month's limits it has used (tool calls, heavy jobs, members), " +
        `when they reset, and what the bigger plans add. A heavy job is ${HEAVY_JOB}. Use it for 'what plan am I ` +
        "on', 'how much have we used', or after an upgrade to check it went through. To upgrade, use upgrade_plan.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        company: z.string(),
        plan: z.object({ plan_id: z.string(), name: z.string(), price_usd_cents: z.number(), status: z.string(), current_period_end: z.string().nullable() }),
        month: z.string(),
        resets_on: z.string(),
        usage: z.array(z.object({ meter: z.string(), label: z.string(), used: z.number(), limit: z.number() })),
        upgrades: z.array(z.object({ plan_id: z.string(), name: z.string(), price_usd_cents: z.number(), monthly_tool_calls: z.number(), monthly_heavy_jobs: z.number(), max_members: z.number(), max_units: z.number() })),
        can_upgrade: z.boolean(),
        pricing_url: z.string(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGET_URIS.planUsage } },
    },
    handled("get_my_plan", async () => {
      const month = monthOf(new Date());
      const [plan, plans, used, members, units] = await Promise.all([
        currentPlan(env, ctx),
        listPlans(db),
        meterFor(env, ctx).usage(month),
        membersOf(ctx),
        unitsOf(ctx),
      ]);
      const usage = [
        { meter: "tool_calls", label: "Tool calls", used: used.tool_calls, limit: plan.monthly_tool_calls },
        { meter: "heavy_jobs", label: "Heavy jobs", used: used.heavy_jobs, limit: plan.monthly_heavy_jobs },
        { meter: "members", label: "Members", used: members, limit: plan.max_members },
        { meter: "units", label: "Units", used: units, limit: plan.max_units },
      ];
      const upgrades = plans
        .filter((p) => p.rank > plan.rank)
        .map(({ plan_id, name, price_usd_cents, monthly_tool_calls, monthly_heavy_jobs, max_members, max_units }) => ({
          plan_id, name, price_usd_cents, monthly_tool_calls, monthly_heavy_jobs, max_members, max_units,
        }));
      const text =
        `${ctx.companyName} is on the ${plan.name} plan${plan.status === "active" ? "" : ` (${plan.status.replace("_", " ")})`}. ` +
        `This month: ${usage.map((u) => `${u.label.toLowerCase()} ${u.used.toLocaleString("en")} of ${u.limit.toLocaleString("en")}`).join(", ")}. ` +
        `Limits reset on ${resetsOn(new Date())}.` +
        (upgrades.length > 0 ? ` Bigger plans: ${upgrades.map((u) => `${u.name} $${u.price_usd_cents / 100}/month`).join(", ")}.` : "");
      return toolResult(text, {
        company: ctx.companyName,
        plan: { plan_id: plan.plan_id, name: plan.name, price_usd_cents: plan.price_usd_cents, status: plan.status, current_period_end: plan.current_period_end },
        month,
        resets_on: resetsOn(new Date()),
        usage,
        upgrades,
        can_upgrade: ctx.role === "admin" && upgrades.length > 0,
        pricing_url: pricingUrl(env),
      });
    }),
  );

  server.registerTool(
    "upgrade_plan",
    {
      title: "Upgrade the company's plan",
      description:
        "Move the company to a bigger plan (admins only). Opens Stripe Checkout in the user's browser, " +
        "outside the chat; never ask for card details yourself. The plan changes only once Stripe confirms " +
        "the payment: tell the user to check with get_my_plan afterwards. Use when the user asks to upgrade, " +
        "or after a 'Plan limit reached' message if they want more.",
      inputSchema: z.object({
        plan: z.enum(["pro", "business"]).describe("The plan to move to: pro = Growth, business = Agency."),
        confirmation_token: confirmationTokenField,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    handled("upgrade_plan", async (args: { plan: "pro" | "business"; confirmation_token?: string }, request: ServerContext) => {
      if (ctx.role !== "admin") return adminOnly(ctx, "upgrade_plan");

      // Round 2: the client opened (or declined) the Checkout page. Nothing changes here: only Stripe's webhook does that.
      const sealed = request.mcpReq.requestState<ConfirmState>();
      if (sealed !== undefined && typeof sealed === "object") {
        const answer = inputResponse(request.mcpReq.inputResponses, CHECKOUT_KEY);
        const opened = answer.kind === "elicit" && answer.action === "accept";
        return toolResult(
          opened
            ? "Stripe Checkout is open in the browser. The plan changes as soon as Stripe confirms the payment; check with get_my_plan in a moment."
            : "No change: the checkout wasn't opened. The plan is the same.",
          { checkout_opened: opened },
        );
      }

      let checkout;
      try {
        checkout = await startCheckout(env, ctx, args.plan);
      } catch (error) {
        if (error instanceof StripeConfigError) return toolError(`Billing isn't available: ${error.message}`);
        throw error;
      }
      if ("error" in checkout) return toolError(`No upgrade started: ${checkout.error}`);
      const price = `$${checkout.plan.price_usd_cents / 100} a month`;
      const message =
        `Open Stripe Checkout to move ${ctx.companyName} to ${checkout.plan.name} (${price}, Stripe test mode). ` +
        "You pay on Stripe's page; Stockroom never sees card details.";

      if (clientCanOpenUrl(request)) {
        const state: ConfirmState = {
          tool: "upgrade_plan",
          args: await hashArgs(args),
          nonce: crypto.randomUUID(),
          word: checkout.plan.plan_id,
          expiresAt: Date.now() + CONFIRM_TTL_SECONDS * 1000,
        };
        return inputRequired({
          inputRequests: { [CHECKOUT_KEY]: inputRequired.elicitUrl({ message, url: checkout.url }) },
          requestState: await confirm.mint(state, request),
        });
      }
      // Fallback for clients without URL elicitation: the link itself, to show the user.
      return toolResult(
        `${message} Give the user this link to open in their browser: ${checkout.url} . The plan changes once Stripe confirms the payment; then check with get_my_plan.`,
        { checkout_url: checkout.url, plan: checkout.plan.plan_id, price_usd_cents: checkout.plan.price_usd_cents },
      );
    }),
  );
}
