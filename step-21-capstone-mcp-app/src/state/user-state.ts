/**
 * UserState: one Durable Object per signed-in user IN ONE COMPANY, named
 * org:<orgId>:user:<userId> (tenantObjectName, from the verified tenant
 * context). It holds small things that must be exact, right now:
 *
 *   a rate limit      how many write tools this user called in the last minute
 *   webhooks          this user's event subscriptions (step 15)
 *   spent nonces      confirmations already used (step 16), so none works twice
 *
 * Why a Durable Object: every request for one name reaches the same single
 * object, and it handles them one at a time, so two calls can never both read
 * a stale count. Workers KV can be a minute
 * stale; Neon is for business records, not per-user scratch state.
 *
 * The /mcp handler stays stateless (createMcpHandler, a new McpServer per
 * request). This is NOT the old McpAgent pattern of one Durable Object per MCP
 * session: the object belongs to the user, not to a connection.
 *
 * Storage is the object's own SQLite database, used through the synchronous
 * key-value API (ctx.storage.kv). When no requests arrive, the object is
 * evicted from memory; its storage stays, and an alarm can wake it.
 */
import { DurableObject } from "cloudflare:workers";

export const RATE_LIMIT = { max: 20, windowMs: 60_000 } as const;

/** A subscription's filter values: plain JSON, so they survive Durable Object RPC. */
export type SubscriptionArguments = Record<string, number | boolean>;

export type WebhookSubscription = {
  /** Derived from (principal, url, name, arguments): a routing handle, never accepted as input. */
  id: string;
  name: string;
  /** The subscription's filter: min_balance (rent.overdue) or urgent_only (ticket.opened). */
  arguments: SubscriptionArguments;
  url: string;
  /** The client's whsec_ signing secret. Stays inside this object and the delivery code. */
  secret: string;
  expiresAt: number;
  active: boolean;
  lastDeliveryAt: number | null;
  lastError: string | null;
};

export type RateCheck = { allowed: true; remaining: number } | { allowed: false; retryAfterSeconds: number };

const RATE_KEY = "rate";
const WEBHOOKS_KEY = "webhooks";
const VERIFIED_KEY = "verified-urls";
const SPENT_KEY = "spent-confirmations";
/** A verified callback URL stays verified this long (the spec's per-(principal, url) cache). */
export const VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000;

export class UserState extends DurableObject<Env> {
  /**
   * The rate limit, as a sliding window: the times of this user's allowed
   * write calls in the last minute. Exact, because only this object counts
   * this user's calls, one at a time.
   */
  hit(max: number = RATE_LIMIT.max, windowMs: number = RATE_LIMIT.windowMs): RateCheck {
    const now = Date.now();
    const recent = (this.ctx.storage.kv.get<number[]>(RATE_KEY) ?? []).filter((t) => t > now - windowMs);
    if (recent.length >= max) {
      const oldest = recent[0] ?? now;
      this.ctx.storage.kv.put(RATE_KEY, recent);
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((oldest + windowMs - now) / 1000)) };
    }
    recent.push(now);
    this.ctx.storage.kv.put(RATE_KEY, recent);
    return { allowed: true, remaining: max - recent.length };
  }

  // --- MCP Events: this user's webhook subscriptions (step 15) ---------------

  /** Live subscriptions, optionally for one event name. Expired ones are dropped here. */
  webhooks(name?: string): WebhookSubscription[] {
    const now = Date.now();
    const all = this.ctx.storage.kv.get<WebhookSubscription[]>(WEBHOOKS_KEY) ?? [];
    const live = all.filter((w) => w.expiresAt > now);
    if (live.length !== all.length) this.ctx.storage.kv.put(WEBHOOKS_KEY, live);
    return name === undefined ? live : live.filter((w) => w.name === name);
  }

  /** Creates or refreshes a subscription (same id): new secret and TTL, active again. */
  upsertWebhook(subscription: WebhookSubscription): { created: boolean; previous: WebhookSubscription | null } {
    const all = this.webhooks();
    const previous = all.find((w) => w.id === subscription.id) ?? null;
    const next = [...all.filter((w) => w.id !== subscription.id), { ...subscription, lastDeliveryAt: previous?.lastDeliveryAt ?? null, lastError: previous?.lastError ?? null }];
    this.ctx.storage.kv.put(WEBHOOKS_KEY, next);
    return { created: previous === null, previous };
  }

  removeWebhook(id: string): boolean {
    const all = this.webhooks();
    const next = all.filter((w) => w.id !== id);
    this.ctx.storage.kv.put(WEBHOOKS_KEY, next);
    return next.length !== all.length;
  }

  /** Records how a delivery went: a category, never the endpoint's response. */
  recordDelivery(id: string, error: string | null): void {
    const all = this.webhooks();
    this.ctx.storage.kv.put(
      WEBHOOKS_KEY,
      all.map((w) => (w.id === id ? { ...w, lastDeliveryAt: Date.now(), lastError: error } : w)),
    );
  }

  /** Has this user's callback URL proved it wants deliveries (the verification handshake)? */
  isVerified(url: string): boolean {
    const verified = this.ctx.storage.kv.get<Record<string, number>>(VERIFIED_KEY) ?? {};
    return (verified[url] ?? 0) > Date.now();
  }

  markVerified(url: string): void {
    const now = Date.now();
    const verified = Object.fromEntries(
      Object.entries(this.ctx.storage.kv.get<Record<string, number>>(VERIFIED_KEY) ?? {}).filter(([, until]) => until > now),
    );
    verified[url] = now + VERIFICATION_TTL_MS;
    this.ctx.storage.kv.put(VERIFIED_KEY, verified);
  }

  /**
   * Spends a confirmation's one-time nonce: true the first time, false ever
   * after (until it expires, when the confirmation is refused anyway). One
   * object per user handles calls one at a time, so two retries racing with
   * the same confirmation can't both win.
   */
  spendNonce(nonce: string, expiresAt: number): boolean {
    const now = Date.now();
    const spent = Object.fromEntries(
      Object.entries(this.ctx.storage.kv.get<Record<string, number>>(SPENT_KEY) ?? {}).filter(([, until]) => until > now),
    );
    if (nonce in spent) return false;
    spent[nonce] = expiresAt;
    this.ctx.storage.kv.put(SPENT_KEY, spent);
    return true;
  }
}
