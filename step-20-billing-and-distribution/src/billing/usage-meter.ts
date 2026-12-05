/**
 * CompanyUsage (step 20): one Durable Object per company, named
 * org:<orgId> (companyObjectName), counting this month's usage against the
 * company's plan. Everyone in the company shares it, so the limit is the
 * company's, and no other company's usage can touch it.
 *
 * Why a Durable Object: it handles one request at a time. consume() reads
 * the count, compares it with the limit and writes it back with no `await`
 * in between, so twenty calls at once are counted one after another and the
 * twenty-first past the limit is refused. A count in KV or a database row
 * read-then-written by the Worker could let several through together.
 */
import { DurableObject } from "cloudflare:workers";

export const METERS = ["tool_calls", "heavy_jobs"] as const;
export type Meter = (typeof METERS)[number];
export type MeterCheck = { allowed: boolean; used: number; limit: number };
export type MonthUsage = Record<Meter, number>;

/** A month as YYYY-MM (UTC). Limits reset when it changes. */
export const monthOf = (date: Date) => date.toISOString().slice(0, 7);
const MONTH = /^\d{4}-\d{2}$/;
/** Old months are kept briefly for get_my_plan's history, then dropped. */
const KEEP_MONTHS = 3;

export class CompanyUsage extends DurableObject<Env> {
  private key(month: string, meter: Meter): string {
    if (!MONTH.test(month) || !METERS.includes(meter)) throw new Error("bad usage key");
    return `usage:${month}:${meter}`;
  }

  /**
   * Adds `amount` to a meter if it stays within `limit`; otherwise changes
   * nothing. All or nothing, and atomic.
   */
  consume(month: string, meter: Meter, amount: number, limit: number): MeterCheck {
    if (!Number.isInteger(amount) || amount < 1 || !Number.isInteger(limit) || limit < 0) throw new Error("bad usage amount");
    const key = this.key(month, meter);
    const used = this.ctx.storage.kv.get<number>(key) ?? 0;
    if (used + amount > limit) return { allowed: false, used, limit };
    this.ctx.storage.kv.put(key, used + amount);
    this.forgetOldMonths(month);
    return { allowed: true, used: used + amount, limit };
  }

  /** Gives back what consume() took, when the work it paid for didn't start. */
  release(month: string, meter: Meter, amount: number): void {
    const key = this.key(month, meter);
    const used = this.ctx.storage.kv.get<number>(key) ?? 0;
    this.ctx.storage.kv.put(key, Math.max(0, used - amount));
  }

  usage(month: string): MonthUsage {
    return {
      tool_calls: this.ctx.storage.kv.get<number>(this.key(month, "tool_calls")) ?? 0,
      heavy_jobs: this.ctx.storage.kv.get<number>(this.key(month, "heavy_jobs")) ?? 0,
    };
  }

  private forgetOldMonths(current: string): void {
    const [y, m] = current.split("-").map(Number) as [number, number];
    const oldest = new Date(Date.UTC(y, m - 1 - KEEP_MONTHS, 1)).toISOString().slice(0, 7);
    const stale = [...this.ctx.storage.kv.list({ prefix: "usage:" })].map(([key]) => key).filter((key) => (key.split(":")[1] ?? "") < oldest);
    for (const key of stale) this.ctx.storage.kv.delete(key);
  }
}
