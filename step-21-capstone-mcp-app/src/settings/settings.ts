import { z } from "zod";
import { type TenantContext, tenantKey } from "../tenant/context";
import type { TenantDatabase } from "../tenant/router";

export const CURRENCIES = ["PKR", "USD", "EUR", "GBP", "AED", "SAR"] as const;

export const settingsSchema = z.object({
  currency: z.enum(CURRENCIES),
  /** Days after the due date before rent counts as overdue and reminders start. */
  grace_days: z.number().int().min(0).max(30),
  /** Days between rent reminders. */
  reminder_every_days: z.number().int().min(1).max(30),
  /** The most reminders sent for one invoice (0 turns reminders off). */
  max_reminders: z.number().int().min(0).max(10),
});
export type CompanySettings = z.infer<typeof settingsSchema>;

/** What a company gets until a manager changes something. */
export const DEFAULT_SETTINGS: CompanySettings = {
  currency: "PKR",
  grace_days: 3,
  reminder_every_days: 7,
  max_reminders: 3,
};

/** Settings change rarely and are read often; KV may be up to a minute stale, and updates delete the entry. */
const SETTINGS_CACHE_SECONDS = 300;

const settingsKey = (ctx: Pick<TenantContext, "orgId">) => tenantKey(ctx, "settings");

/**
 * The company's settings: from KV if cached, else from its database (through
 * the tenant router, so RLS applies), then cached. The KV key starts with the
 * company, org:<orgId>:settings, so two companies can never share an entry.
 */
export async function readSettings(
  cache: KVNamespace,
  db: TenantDatabase,
  ctx: Pick<TenantContext, "orgId">,
): Promise<CompanySettings> {
  const cached = settingsSchema.safeParse(await cache.get(settingsKey(ctx), "json"));
  if (cached.success) return cached.data;

  const [row] = await db.run((query) =>
    query<CompanySettings>(
      `SELECT currency, grace_days, reminder_every_days, max_reminders
       FROM company_settings WHERE org_id = $1`,
      [ctx.orgId],
    ),
  );
  const settings = row === undefined ? DEFAULT_SETTINGS : settingsSchema.parse(row);
  await cache.put(settingsKey(ctx), JSON.stringify(settings), { expirationTtl: SETTINGS_CACHE_SECONDS });
  return settings;
}

/**
 * Saves new settings (only the fields given change) and clears the cache, so
 * the next read in any Worker fetches the new values. Callers check the role.
 */
export async function updateSettings(
  cache: KVNamespace,
  db: TenantDatabase,
  ctx: Pick<TenantContext, "orgId" | "userId">,
  changes: Partial<CompanySettings>,
): Promise<CompanySettings> {
  const current = await readSettings(cache, db, ctx);
  const next = settingsSchema.parse({ ...current, ...changes });
  await db.run(
    (query) =>
      query(
        `INSERT INTO company_settings (org_id, currency, grace_days, reminder_every_days, max_reminders, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (org_id) DO UPDATE SET
           currency = EXCLUDED.currency,
           grace_days = EXCLUDED.grace_days,
           reminder_every_days = EXCLUDED.reminder_every_days,
           max_reminders = EXCLUDED.max_reminders,
           updated_at = now(),
           updated_by = EXCLUDED.updated_by`,
        [ctx.orgId, next.currency, next.grace_days, next.reminder_every_days, next.max_reminders, ctx.userId],
      ),
    { readOnly: false },
  );
  await cache.delete(settingsKey(ctx));
  return next;
}
