/**
 * UserState: one Durable Object per signed-in user IN ONE COMPANY, named
 * org:<orgId>:user:<userId> (tenantObjectName, from the verified tenant
 * context). It holds two small things that must be exact, right now:
 *
 *   the draft order   built over several messages, kept between tool calls
 *   a rate limit      how many write tools this user called in the last minute
 *   spent nonces      confirmations already used (step 16), so none works twice
 *
 * Why a Durable Object: every request for one name reaches the same single
 * object, and it handles them one at a time, so two calls can never both read
 * a stale count or overwrite each other's draft. Workers KV can be a minute
 * stale; Neon is for business records, not per-user scratch state.
 *
 * The /mcp handler stays stateless (createMcpHandler, a new McpServer per
 * request). This is NOT the old McpAgent pattern of one Durable Object per MCP
 * session: the object belongs to the user, not to a connection, so the draft
 * survives a new chat, a reconnect, or a different client.
 *
 * Storage is the object's own SQLite database, used through the synchronous
 * key-value API (ctx.storage.kv). When no requests arrive, the object is
 * evicted from memory; its storage stays, and an alarm can wake it.
 */
import { DurableObject } from "cloudflare:workers";

export type DraftLine = { product: string; quantity: number };
export type Draft = {
  customer_email: string | null;
  lines: DraftLine[];
  /** Goes up on every change, so submit_draft can tell if the draft moved under it. */
  version: number;
  /** Milliseconds since the epoch. */
  updated_at: number;
};

export const DRAFT_LIMITS = { lines: 20, quantity: 10_000 } as const;
/** A draft nobody has touched for this long is cleared by the alarm. */
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
/** At most this many write-tool calls per user per window. */
export const RATE_LIMIT = { max: 20, windowMs: 60_000 } as const;

export type DraftChange = {
  customer_email?: string;
  /** Lines to add; a product already in the draft gets the quantity added. Names are the catalog's exact names. */
  add?: DraftLine[];
  /** Products to take out of the draft. */
  remove?: string[];
};

/** One webhook subscription (MCP Events), held for its granted lifetime. */
export type WebhookSubscription = {
  /** Derived from (principal, url, name, arguments): a routing handle, never accepted as input. */
  id: string;
  name: string;
  /** The subscription's arguments (only order.created takes one: min_total). */
  arguments: { min_total?: number };
  url: string;
  /** The client's whsec_ signing secret. Stays inside this object and the delivery code. */
  secret: string;
  expiresAt: number;
  active: boolean;
  lastDeliveryAt: number | null;
  lastError: string | null;
};

export type DraftUpdate = { ok: true; draft: Draft } | { ok: false; reason: string };
export type RateCheck = { allowed: true; remaining: number } | { allowed: false; retryAfterSeconds: number };

const DRAFT_KEY = "draft";
const RATE_KEY = "rate";
const WEBHOOKS_KEY = "webhooks";
const VERIFIED_KEY = "verified-urls";
const SPENT_KEY = "spent-confirmations";
/** A verified callback URL stays verified this long (the spec's per-(principal, url) cache). */
export const VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000;

export class UserState extends DurableObject<Env> {
  /** The current draft, or null when there is none. */
  getDraft(): Draft | null {
    return this.ctx.storage.kv.get<Draft>(DRAFT_KEY) ?? null;
  }

  /** Applies one change to the draft, all or nothing, and (re)starts its 24-hour clock. */
  async updateDraft(change: DraftChange): Promise<DraftUpdate> {
    const now = Date.now();
    const current = this.getDraft();
    const lines = new Map((current?.lines ?? []).map((l) => [l.product, l.quantity]));
    for (const product of change.remove ?? []) lines.delete(product);
    for (const line of change.add ?? []) lines.set(line.product, (lines.get(line.product) ?? 0) + line.quantity);

    const tooMany = [...lines].find(([, quantity]) => quantity > DRAFT_LIMITS.quantity);
    if (tooMany) return { ok: false, reason: `${tooMany[0]} would be ${tooMany[1]}; the most on one line is ${DRAFT_LIMITS.quantity}.` };
    if (lines.size > DRAFT_LIMITS.lines) return { ok: false, reason: `A draft holds at most ${DRAFT_LIMITS.lines} products.` };

    const draft: Draft = {
      customer_email: change.customer_email ?? current?.customer_email ?? null,
      lines: [...lines].map(([product, quantity]) => ({ product, quantity })),
      version: (current?.version ?? 0) + 1,
      updated_at: now,
    };
    this.ctx.storage.kv.put(DRAFT_KEY, draft);
    // One alarm per object: setting it again moves it to 24 hours from this change.
    await this.ctx.storage.setAlarm(now + DRAFT_TTL_MS);
    return { ok: true, draft };
  }

  /**
   * Clears the draft. With `expectedVersion`, only if the draft is still that
   * version: submit_draft passes the version it saved, so a line added while
   * the order was being written isn't thrown away.
   */
  async clearDraft(expectedVersion?: number): Promise<{ cleared: boolean }> {
    const current = this.getDraft();
    if (current === null) return { cleared: false };
    if (expectedVersion !== undefined && current.version !== expectedVersion) return { cleared: false };
    this.ctx.storage.kv.delete(DRAFT_KEY);
    await this.ctx.storage.deleteAlarm();
    return { cleared: true };
  }

  /** The alarm: clears a draft untouched for 24 hours (or re-arms if it was touched since). */
  async alarm(): Promise<void> {
    const draft = this.getDraft();
    if (draft === null) return;
    const due = draft.updated_at + DRAFT_TTL_MS;
    if (Date.now() >= due) {
      this.ctx.storage.kv.delete(DRAFT_KEY);
    } else {
      await this.ctx.storage.setAlarm(due);
    }
  }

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
