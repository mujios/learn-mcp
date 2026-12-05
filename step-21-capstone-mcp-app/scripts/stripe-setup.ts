/**
 * Sets up Stripe (TEST MODE ONLY) for this server, and is safe to run again.
 *
 *   yarn stripe:setup                                         prices -> dev branch
 *   yarn stripe:setup --production --webhook https://<worker>/billing/stripe/webhook
 *
 * 1. The Growth and Agency products, each with a monthly USD price, found by
 *    a fixed lookup key (stockroom_lettings_growth_monthly, ...) so a second
 *    run reuses them.
 * 2. Their price IDs, written into the `plans` table of the chosen branch
 *    (price IDs belong to one Stripe account, so they aren't in a migration).
 * 3. With --webhook: the endpoint for the three events the server handles.
 *    Stripe shows an endpoint's signing secret only when it is created, so
 *    an existing endpoint for the same URL is replaced. The secret goes into
 *    .env (STRIPE_WEBHOOK_SECRET, or STRIPE_WEBHOOK_SECRET_PRODUCTION), never
 *    to the screen; the deploy uploads it as a Worker secret.
 *
 * Needs STRIPE_SECRET_KEY=sk_test_... in .env. A live key is refused.
 */
import pg from "pg";
import { parseArgs } from "node:util";
import { PLAN_CATALOG } from "../src/billing/catalog.ts";
import { databaseTarget, setEnvLine } from "./database-url.ts";

const { values } = parseArgs({
  options: {
    production: { type: "boolean", default: false },
    staging: { type: "boolean", default: false },
    webhook: { type: "string" },
  },
});
const target = databaseTarget();
const key = process.env.STRIPE_SECRET_KEY ?? "";
if (!key.startsWith("sk_test_")) {
  throw new Error("Set STRIPE_SECRET_KEY to a Stripe TEST secret key (sk_test_...) in .env. Live keys are refused.");
}

// From the catalogue (src/billing/catalog.ts), so Stripe and /pricing can't
// disagree. The lookup keys are this product's own: the sales assistant's
// prices (step 20) live in the same test account.
const PAID_PLANS = PLAN_CATALOG.filter((p) => p.price_usd_cents > 0).map((p) => ({
  plan_id: p.plan_id,
  name: `Stockroom Lettings ${p.name}`,
  cents: p.price_usd_cents,
  lookup: `stockroom_lettings_${p.name.toLowerCase()}_monthly`,
}));
const WEBHOOK_EVENTS = ["checkout.session.completed", "customer.subscription.updated", "customer.subscription.deleted"];

async function stripe<T>(method: "GET" | "POST" | "DELETE", path: string, form?: Record<string, string>): Promise<T> {
  const response = await fetch(`https://api.stripe.com/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${key}`, "content-type": "application/x-www-form-urlencoded" },
    body: form ? new URLSearchParams(form) : undefined,
  });
  const data = (await response.json()) as T & { error?: { message?: string } };
  if (!response.ok) throw new Error(`Stripe ${method} ${path.split("?")[0]}: ${response.status} ${data.error?.message ?? ""}`);
  return data;
}

// 1. Products and prices.
const priceIds: Record<string, string> = {};
for (const plan of PAID_PLANS) {
  const found = await stripe<{ data: { id: string; unit_amount: number }[] }>("GET", `/prices?lookup_keys[]=${plan.lookup}&active=true`);
  const existing = found.data[0];
  if (existing && existing.unit_amount === plan.cents) {
    priceIds[plan.plan_id] = existing.id;
    console.log(`${plan.name}: price ${existing.id} (exists)`);
    continue;
  }
  const product = await stripe<{ id: string }>("POST", "/products", { name: plan.name });
  const price = await stripe<{ id: string }>("POST", "/prices", {
    product: product.id,
    currency: "usd",
    unit_amount: String(plan.cents),
    "recurring[interval]": "month",
    lookup_key: plan.lookup,
    // A price whose amount changed takes the lookup key over from the old one.
    transfer_lookup_key: "true",
  });
  priceIds[plan.plan_id] = price.id;
  console.log(`${plan.name}: price ${price.id} (created)`);
}

// 2. Into this branch's plans table (as the owner: plans is read-only to the app).
const client = new pg.Client({ connectionString: target.url });
await client.connect();
try {
  for (const [planId, priceId] of Object.entries(priceIds)) {
    await client.query("UPDATE plans SET stripe_price_id = $2 WHERE plan_id = $1", [planId, priceId]);
  }
} finally {
  await client.end();
}
console.log(`Price IDs written to the plans table on the ${target.name} branch (${target.endpoint}).`);

// 3. The webhook endpoint.
if (values.webhook) {
  const url = new URL(values.webhook);
  if (url.protocol !== "https:" || !url.pathname.endsWith("/billing/stripe/webhook")) {
    throw new Error("--webhook must be the deployed https://.../billing/stripe/webhook URL");
  }
  const endpoints = await stripe<{ data: { id: string; url: string }[] }>("GET", "/webhook_endpoints?limit=100");
  for (const old of endpoints.data.filter((e) => e.url === url.toString())) {
    await stripe("DELETE", `/webhook_endpoints/${old.id}`);
    console.log(`Replaced the old endpoint ${old.id}`);
  }
  const form: Record<string, string> = { url: url.toString(), description: "Stockroom (bootcamp, test mode)" };
  WEBHOOK_EVENTS.forEach((event, i) => (form[`enabled_events[${i}]`] = event));
  const endpoint = await stripe<{ id: string; secret: string }>("POST", "/webhook_endpoints", form);
  const name = target.name === "dev" ? "STRIPE_WEBHOOK_SECRET" : `STRIPE_WEBHOOK_SECRET_${target.name.toUpperCase()}`;
  setEnvLine(name, endpoint.secret);
  console.log(`Webhook endpoint ${endpoint.id} for ${WEBHOOK_EVENTS.join(", ")}; its signing secret is in .env as ${name}.`);
}
