/**
 * The little of Stripe this server needs, with fetch (no SDK):
 *   - create a Checkout session (subscription mode) for one plan;
 *   - verify a webhook's signature.
 *
 * TEST MODE ONLY: a key that isn't sk_test_ is refused before any request,
 * so a live key pasted by mistake can never charge anyone from this bootcamp.
 * Card details never touch this server: Checkout is Stripe's own page,
 * opened in the browser, outside the chat.
 */
const STRIPE_API = "https://api.stripe.com/v1";
/** Stripe's default; an older signed timestamp is treated as a replay. */
export const WEBHOOK_TOLERANCE_SECONDS = 300;

export class StripeConfigError extends Error {}

function testKey(env: Pick<Env, "STRIPE_SECRET_KEY">): string {
  const key = env.STRIPE_SECRET_KEY;
  if (typeof key !== "string" || !key.startsWith("sk_test_")) {
    throw new StripeConfigError("Billing runs in Stripe test mode only, and STRIPE_SECRET_KEY isn't a test key.");
  }
  return key;
}

export type CheckoutSession = { id: string; url: string; expires_at: number };

/** A Checkout session for one subscription. client_reference_id is for Stripe's dashboard only: we never trust it back. */
export async function createCheckoutSession(
  env: Pick<Env, "STRIPE_SECRET_KEY">,
  input: { priceId: string; customerEmail: string | null; successUrl: string; cancelUrl: string; reference: string },
): Promise<CheckoutSession> {
  const body = new URLSearchParams({
    mode: "subscription",
    "line_items[0][price]": input.priceId,
    "line_items[0][quantity]": "1",
    success_url: input.successUrl,
    cancel_url: input.cancelUrl,
    client_reference_id: input.reference,
  });
  if (input.customerEmail) body.set("customer_email", input.customerEmail);
  const response = await fetch(`${STRIPE_API}/checkout/sessions`, {
    method: "POST",
    headers: { authorization: `Bearer ${testKey(env)}`, "content-type": "application/x-www-form-urlencoded" },
    body,
  });
  const data = (await response.json().catch(() => ({}))) as Partial<CheckoutSession> & { error?: { message?: string } };
  if (!response.ok || typeof data.id !== "string" || typeof data.url !== "string") {
    throw new Error(`Stripe didn't create the Checkout session (${response.status} ${data.error?.message ?? ""})`.trim());
  }
  return { id: data.id, url: data.url, expires_at: Number(data.expires_at ?? 0) };
}

const encoder = new TextEncoder();
const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, encoder.encode(message)));
}

function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export type StripeEvent = {
  id: string;
  type: string;
  created: number;
  livemode: boolean;
  data: { object: Record<string, unknown> };
};

/**
 * Checks the Stripe-Signature header (t=<seconds>,v1=<hex HMAC of "t.payload">)
 * against the RAW body. Returns the event, or the reason it was rejected.
 */
export async function verifyWebhook(
  payload: string,
  header: string | null,
  secret: string | undefined,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<{ ok: true; event: StripeEvent } | { ok: false; reason: string }> {
  if (!secret?.startsWith("whsec_")) return { ok: false, reason: "webhook secret not configured" };
  if (!header) return { ok: false, reason: "no signature" };
  const parts = header.split(",").map((p) => p.split("=") as [string, string]);
  const timestamp = Number(parts.find(([k]) => k === "t")?.[1]);
  const signatures = parts.filter(([k]) => k === "v1").map(([, v]) => v);
  if (!Number.isInteger(timestamp) || signatures.length === 0) return { ok: false, reason: "malformed signature" };
  if (Math.abs(nowSeconds - timestamp) > WEBHOOK_TOLERANCE_SECONDS) return { ok: false, reason: "signature too old" };
  const expected = await hmacHex(secret, `${timestamp}.${payload}`);
  if (!signatures.some((s) => sameText(s, expected))) return { ok: false, reason: "bad signature" };

  let event: StripeEvent;
  try {
    event = JSON.parse(payload) as StripeEvent;
  } catch {
    return { ok: false, reason: "not JSON" };
  }
  if (typeof event.id !== "string" || typeof event.type !== "string" || typeof event.created !== "number") {
    return { ok: false, reason: "not a Stripe event" };
  }
  if (event.livemode) return { ok: false, reason: "live-mode event refused (test mode only)" };
  return { ok: true, event };
}

/** Signs a payload as Stripe would: for tests and the local webhook check script. */
export async function signForTest(payload: string, secret: string, timestamp = Math.floor(Date.now() / 1000)): Promise<string> {
  return `t=${timestamp},v1=${await hmacHex(secret, `${timestamp}.${payload}`)}`;
}
