import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { readCatalog } from "../sales/catalog";
import { createOrder } from "../sales/orders";
import { userStateFor } from "../state/access";
import { DRAFT_LIMITS, DRAFT_TTL_MS, type Draft } from "../state/user-state";
import type { TenantContext } from "../tenant/context";
import type { TenantDatabase } from "../tenant/router";
import { emitOrderCreated } from "../events/emit";
import { type Confirmer, confirmationTokenField } from "../security/confirm";
import { toolError, toolResult } from "./results";
import { handled } from "./sales";

const CURRENCY = "PKR";

const draftSchema = z.object({
  customer: z.string().nullable(),
  customer_email: z.string().nullable(),
  lines: z.array(
    z.object({ product: z.string(), quantity: z.number(), unit_price: z.number(), amount: z.number() }),
  ),
  total: z.number(),
  currency: z.string(),
  expires_at: z.string().nullable(),
});
export type DraftView = z.infer<typeof draftSchema>;

const lineSchema = z.object({
  product: z.string().trim().min(1).max(200).describe("The product's name, e.g. 'Basmati Rice 5kg'."),
  quantity: z.number().int().min(1).max(DRAFT_LIMITS.quantity),
});

/** The draft with today's catalog prices, for the model and the user. */
export function priced(
  draft: Draft | null,
  catalog: Awaited<ReturnType<typeof readCatalog>>,
): DraftView {
  const priceOf = new Map(catalog.products.map((p) => [p.name, p.list_price]));
  const lines = (draft?.lines ?? []).map((l) => {
    const unit_price = priceOf.get(l.product) ?? 0;
    return { ...l, unit_price, amount: Math.round(unit_price * l.quantity * 100) / 100 };
  });
  const customer = catalog.customers.find((c) => c.email === draft?.customer_email);
  return {
    customer: customer?.name ?? null,
    customer_email: draft?.customer_email ?? null,
    lines,
    total: Math.round(lines.reduce((sum, l) => sum + l.amount, 0) * 100) / 100,
    currency: CURRENCY,
    expires_at: draft ? new Date(draft.updated_at + DRAFT_TTL_MS).toISOString() : null,
  };
}

function describe(view: DraftView): string {
  if (view.lines.length === 0 && view.customer_email === null) return "The draft order is empty.";
  const lines = view.lines.map((l) => `- ${l.quantity} × ${l.product} at ${l.unit_price} = ${l.amount}`);
  return (
    `Draft order for ${view.customer ?? "no customer yet"}:\n${lines.join("\n") || "- (no products yet)"}\n` +
    `Total ${view.total} ${view.currency} at today's prices. It is kept until ${view.expires_at?.slice(0, 16)} UTC ` +
    "unless changed or submitted."
  );
}

/**
 * A draft order built over several messages, kept in the user's own UserState
 * Durable Object. Product and customer names are checked against the
 * company's catalog (Neon, RLS) before anything is saved.
 */
export function registerDraftTools(server: McpServer, db: TenantDatabase, ctx: TenantContext, confirm: Confirmer): void {
  const state = () => userStateFor(env, ctx);
  const catalog = () => db.run((query) => readCatalog(query, ctx.orgId));

  server.registerTool(
    "add_to_draft",
    {
      title: "Add to the draft order",
      description:
        "Add products to the user's draft order, set its customer, or take products out. The " +
        "draft is kept between messages (for 24 hours after its last change), so an order can " +
        "be built over a conversation. A product already in the draft gets the quantity added. " +
        "Nothing is ordered until submit_draft.",
      inputSchema: z
        .object({
          customer_email: z.email().max(200).optional().describe("The customer this order is for."),
          lines: z.array(lineSchema).max(DRAFT_LIMITS.lines).optional(),
          remove: z.array(z.string().trim().min(1).max(200)).max(DRAFT_LIMITS.lines).optional()
            .describe("Products to take out of the draft."),
        })
        .refine((v) => v.customer_email ?? v.lines?.length ?? v.remove?.length, "Give a customer, products to add, or products to remove."),
      outputSchema: draftSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    handled("add_to_draft", async ({ customer_email, lines, remove }) => {
      const known = await catalog();
      // Every name is matched to the catalog's spelling; anything unknown stops the change.
      const names = new Map(known.products.map((p) => [p.name.toLowerCase(), p.name]));
      const unknown = [...(lines ?? []).map((l) => l.product), ...(remove ?? [])].filter((p) => !names.has(p.toLowerCase()));
      if (unknown.length > 0) {
        return toolError(
          `Not in ${ctx.companyName}'s catalog: ${unknown.map((p) => `"${p}"`).join(", ")}. Nothing was changed. ` +
            "Use find_products to find the right name.",
        );
      }
      const email = customer_email?.toLowerCase();
      if (email !== undefined && !known.customers.some((c) => c.email === email)) {
        return toolError(`${email} isn't a customer of ${ctx.companyName}. Nothing was changed. Ask the user for the right email.`);
      }
      const update = await state().updateDraft({
        ...(email !== undefined && { customer_email: email }),
        add: (lines ?? []).map((l) => ({ product: names.get(l.product.toLowerCase())!, quantity: l.quantity })),
        remove: (remove ?? []).map((p) => names.get(p.toLowerCase())!),
      });
      if (!update.ok) return toolError(`${update.reason} Nothing was changed.`);
      const view = priced(update.draft, known);
      return toolResult(`Saved. ${describe(view)}`, view);
    }),
  );

  server.registerTool(
    "view_draft",
    {
      title: "Show the draft order",
      description: "Show the user's draft order: customer, products, quantities and the total at today's prices.",
      inputSchema: z.object({}),
      outputSchema: draftSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    handled("view_draft", async () => {
      const [draft, known] = await Promise.all([state().getDraft(), catalog()]);
      const view = priced(draft, known);
      return toolResult(describe(view), view);
    }),
  );

  server.registerTool(
    "clear_draft",
    {
      title: "Throw away the draft order",
      description:
        "Delete the user's draft order. The user confirms by typing CLEAR (or, without forms, " +
        "the first call returns a confirmation_token to send back after they agree).",
      inputSchema: z.object({ confirmation_token: confirmationTokenField }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    confirm.guard(
      "clear_draft",
      async () => {
        const draft = await state().getDraft();
        if (draft === null) return { error: "There is no draft order, so there is nothing to throw away." };
        const who = draft.customer_email ?? "no customer yet";
        return { summary: `Throw away your draft order (${draft.lines.length} line(s), ${who}).`, word: "CLEAR" };
      },
      handled("clear_draft", async () => {
        const { cleared } = await state().clearDraft();
        return toolResult(cleared ? "The draft order was thrown away." : "There was no draft order.", { cleared });
      }),
    ),
  );

  server.registerTool(
    "submit_draft",
    {
      title: "Place the draft order",
      description:
        "Place the user's draft order: it becomes a real order (prices from today's catalog) and " +
        "the draft is cleared. Show the draft (view_draft) and get the user's go-ahead first.",
      inputSchema: z.object({}),
      outputSchema: z.object({ order_ref: z.string(), total: z.number(), draft_cleared: z.boolean() }),
      // It creates an order; calling it again would find an empty draft, not order twice.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    handled("submit_draft", async () => {
      const stub = state();
      const draft = await stub.getDraft();
      if (draft === null || draft.lines.length === 0) {
        return toolError("The draft order has no products. Add some with add_to_draft first.");
      }
      if (draft.customer_email === null) {
        return toolError("The draft order has no customer. Set one with add_to_draft (customer_email) first.");
      }
      const result = await db.run(
        (query) =>
          createOrder(query, {
            orgId: ctx.orgId,
            customerEmail: draft.customer_email!,
            orderDate: new Date().toISOString().slice(0, 10),
            lines: draft.lines,
          }),
        { readOnly: false },
      );
      if (result.status !== "created") {
        // The catalog changed since the line was added. Keep the draft so the user can fix it.
        return toolError(
          `The order couldn't be placed (${result.status === "unknown_customer" ? "the customer is no longer in the catalog" : `not in the catalog any more: ${result.products.join(", ")}`}). ` +
            "Nothing was ordered and the draft is kept; fix it with add_to_draft.",
        );
      }
      // Clear only the version that was ordered: a line added meanwhile stays.
      const { cleared } = await stub.clearDraft(draft.version);
      await emitOrderCreated(ctx, result.order.order_ref);
      const { order } = result;
      return toolResult(
        `Placed order ${order.order_ref} for ${order.customer}, total ${order.total} ${CURRENCY}.` +
          (cleared ? " The draft is cleared." : " The draft changed while the order was saved, so it was kept."),
        { order_ref: order.order_ref, total: order.total, draft_cleared: cleared },
      );
    }),
  );
}
