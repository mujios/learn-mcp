/**
 * Webhook delivery for MCP Events, as a profile of Standard Webhooks:
 *
 *   POST <client url>
 *   webhook-id:        msg_… (unique per message, the same on every retry)
 *   webhook-timestamp: Unix seconds (new on every attempt)
 *   webhook-signature: v1,<base64 HMAC-SHA256(secret, id + "." + ts + "." + body)>
 *   X-MCP-Subscription-Id: sub_…
 *
 * Safety rules from the spec this file applies:
 *   - https only; obvious private, loopback and link-local hosts refused. (A
 *     Worker's fetch can't reach a private network anyway, which covers
 *     DNS-rebinding tricks; this check is the extra, explicit layer.)
 *   - never follow redirects (one could point at an internal address);
 *   - a callback must pass a verification handshake (echo a one-time
 *     challenge) before anything is delivered to it, so nobody can aim this
 *     server's deliveries at a victim's URL;
 *   - the endpoint's response is reduced to a category string, never
 *     reflected back (no response oracle).
 */

const TIMEOUT_MS = 5000;
export const ERROR_CATEGORIES = ["connection_refused", "timeout", "tls_error", "http_4xx", "http_5xx", "challenge_failed"] as const;
export type ErrorCategory = (typeof ERROR_CATEGORIES)[number];

const encoder = new TextEncoder();
const base64 = (bytes: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");

/** The bytes of a Standard Webhooks secret, or null if it isn't one (whsec_ + base64 of 24 to 64 bytes). */
export function secretBytes(secret: unknown): Uint8Array | null {
  if (typeof secret !== "string") return null;
  const match = /^whsec_([A-Za-z0-9+/]+={0,2})$/.exec(secret);
  if (!match) return null;
  try {
    const bytes = Uint8Array.from(atob(match[1]!), (c) => c.charCodeAt(0));
    return bytes.length >= 24 && bytes.length <= 64 ? bytes : null;
  } catch {
    return null;
  }
}

/** Is this an address a webhook must never be sent to? (IP literals and local names.) */
function isPrivateHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  if (h.includes(":")) return h === "::1" || h === "::" || h.startsWith("fc") || h.startsWith("fd") || h.startsWith("fe80") || h.startsWith("::ffff:");
  return false;
}

/** Why a callback URL is refused, or null if it's acceptable. */
export function urlProblem(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 2000) return "delivery.url must be a URL of at most 2000 characters";
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "delivery.url is not a valid URL";
  }
  if (url.protocol !== "https:") return "delivery.url must use https";
  if (url.username || url.password) return "delivery.url must not contain credentials";
  if (isPrivateHost(url.hostname)) return "delivery.url must be a public address";
  return null;
}

/** Arguments compared by canonical JSON: keys sorted at every level. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value as object).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** The derived subscription id: deterministic over (principal, url, name, arguments). */
export async function subscriptionId(principal: string, url: string, name: string, args: unknown): Promise<string> {
  const key = canonicalJson([principal, url, name, args ?? {}]);
  return `sub_${hex(await crypto.subtle.digest("SHA-256", encoder.encode(key))).slice(0, 16)}`;
}

async function sign(secret: Uint8Array, id: string, timestamp: number, body: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return `v1,${base64(await crypto.subtle.sign("HMAC", key, encoder.encode(`${id}.${timestamp}.${body}`)))}`;
}

export type PostOutcome = { ok: true; body: string } | { ok: false; error: ErrorCategory; retry: boolean };

/** One signed POST. Retry is false for 410 (the receiver said stop) and 413 (too large), and for 3xx (no redirects). */
export async function postSigned(args: { url: string; secret: string; subscriptionId: string; webhookId: string; body: unknown }): Promise<PostOutcome> {
  const secret = secretBytes(args.secret);
  if (secret === null || urlProblem(args.url) !== null) return { ok: false, error: "http_4xx", retry: false };
  const body = JSON.stringify(args.body);
  const timestamp = Math.floor(Date.now() / 1000);
  let response: Response;
  try {
    response = await fetch(args.url, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        "content-type": "application/json",
        "webhook-id": args.webhookId,
        "webhook-timestamp": String(timestamp),
        "webhook-signature": await sign(secret, args.webhookId, timestamp, body),
        "X-MCP-Subscription-Id": args.subscriptionId,
      },
      body,
    });
  } catch (error) {
    const name = (error as Error).name;
    const message = (error as Error).message.toLowerCase();
    if (name === "TimeoutError" || name === "AbortError") return { ok: false, error: "timeout", retry: true };
    return { ok: false, error: message.includes("tls") || message.includes("certificate") ? "tls_error" : "connection_refused", retry: true };
  }
  if (response.status >= 200 && response.status < 300) return { ok: true, body: (await response.text()).slice(0, 2000) };
  await response.body?.cancel();
  if (response.status >= 500) return { ok: false, error: "http_5xx", retry: true };
  // 408 (timeout), 425 (too early: the receiver doesn't know this id yet) and
  // 429 (slow down) are worth another try. Every other 4xx, 410 and 413
  // included (the spec makes those final), and any redirect, is not.
  return { ok: false, error: "http_4xx", retry: [408, 425, 429].includes(response.status) };
}

/** The verification handshake: the endpoint must echo a fresh one-time challenge in a 2xx body. */
export async function verifyEndpoint(url: string, secret: string, id: string): Promise<ErrorCategory | null> {
  const challenge = hex(crypto.getRandomValues(new Uint8Array(24)).buffer);
  const outcome = await postSigned({
    url,
    secret,
    subscriptionId: id,
    webhookId: `msg_verification_${crypto.randomUUID().replaceAll("-", "")}`,
    body: { type: "verification", challenge },
  });
  if (!outcome.ok) return outcome.error;
  let echoed: unknown;
  try {
    echoed = (JSON.parse(outcome.body) as { challenge?: unknown }).challenge;
  } catch {
    return "challenge_failed";
  }
  // Constant-time compare.
  if (typeof echoed !== "string" || echoed.length !== challenge.length) return "challenge_failed";
  let diff = 0;
  for (let i = 0; i < challenge.length; i++) diff |= echoed.charCodeAt(i) ^ challenge.charCodeAt(i);
  return diff === 0 ? null : "challenge_failed";
}
