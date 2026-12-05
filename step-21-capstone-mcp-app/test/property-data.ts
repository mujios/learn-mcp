import { env } from "cloudflare:workers";
import { type Query, withTransaction } from "../src/db/postgres";
import { SHARED_DATABASE, type DatabaseBinding, tenantKey } from "../src/tenant/context";
import { databaseFor } from "../src/tenant/router";

declare global {
  namespace Cloudflare {
    interface Env {
      /** The OWNER role on the dev branch: test setup and checks only. The Worker never has it. */
      OWNER_DATABASE_URL: string;
      /** The owner of the dedicated database stockroom_enterprise_1. Tests only. */
      OWNER_DATABASE_URL_ENTERPRISE_1: string;
    }
  }
}

const ownerUrlFor = (database: DatabaseBinding) =>
  database === SHARED_DATABASE ? env.OWNER_DATABASE_URL : env.OWNER_DATABASE_URL_ENTERPRISE_1;

/** One statement as the owner (it bypasses row-level security), in its own transaction. */
export const ownerQuery: Query = (text, params) =>
  withTransaction(env.OWNER_DATABASE_URL, (query) => query(text, params));

/** Work as the owner of a database, which sees every company: the view a missing WHERE would get. */
export const asOwner = <T>(work: (query: Query) => Promise<T>, database: DatabaseBinding = SHARED_DATABASE) =>
  withTransaction(ownerUrlFor(database), work);

/** Work as stockroom_app through the tenant router: exactly what a tool gets. */
export const asCompany = <T>(
  orgId: string,
  work: (query: Query) => Promise<T>,
  readOnly = true,
  database: DatabaseBinding = SHARED_DATABASE,
) => databaseFor(env, { orgId, database }).run(work, { readOnly });

/** Work as stockroom_app with NO company set: what a query outside forTenant gets. */
export const asAppWithoutCompany = <T>(work: (query: Query) => Promise<T>) =>
  withTransaction(env.APP_DATABASE_URL, work);

/**
 * Gives a test company the demo portfolio (migration 003), in the shared
 * database or its own dedicated one, as of the given day (default today).
 */
export async function seedCompany(orgId: string, database: DatabaseBinding = SHARED_DATABASE, asOf?: string): Promise<void> {
  await asOwner((query) => query("SELECT seed_demo_portfolio($1, coalesce($2::date, current_date))", [orgId, asOf ?? null]), database);
}

/** Puts a company on a tier, as `yarn db:set-tier` does, and clears the router's cache. */
export async function setTier(orgId: string, database: DatabaseBinding): Promise<void> {
  await asOwner((query) =>
    database === SHARED_DATABASE
      ? query("DELETE FROM tenants WHERE org_id = $1", [orgId])
      : query(
          `INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, 'enterprise', $2)
           ON CONFLICT (org_id) DO UPDATE SET tier = 'enterprise', database_binding = $2`,
          [orgId, database],
        ),
  );
  await env.CACHE.delete(tenantKey({ orgId }, "placement"));
}

/** Every table with company rows, children first (the order deletes must run in). */
export const COMPANY_TABLES = [
  "stripe_events", "checkout_sessions", "company_plans", "audit_log", "events", "event_subscribers",
  "rent_reminders", "payments", "import_rows", "imports", "rent_invoices", "maintenance_tickets",
  "leases", "renters", "units", "properties", "company_settings", "tenants",
] as const;

/** Deletes everything test companies own, children first, in every database. */
export async function deleteCompanies(orgIds: string[]): Promise<void> {
  const ids = [...new Set(orgIds)];
  if (ids.length === 0) return;
  for (const database of [SHARED_DATABASE, "HYPERDRIVE_ENTERPRISE_1"] as const) {
    await asOwner(async (query) => {
      for (const table of COMPANY_TABLES) await query(`DELETE FROM ${table} WHERE org_id = ANY($1)`, [ids]);
    }, database);
  }
}

/**
 * Puts a company on a plan as Stripe's webhook would (step 20), for tests
 * that are about something else and do more than Free allows. Clears the
 * cached plan so the next call sees it.
 */
export async function setPlan(orgId: string, planId: "free" | "pro" | "business"): Promise<void> {
  await asOwner((query) =>
    query(
      `INSERT INTO company_plans (org_id, plan_id, status, last_event_created) VALUES ($1, $2, 'active', 0)
       ON CONFLICT (org_id) DO UPDATE SET plan_id = $2, status = 'active'`,
      [orgId, planId],
    ),
  );
  await env.CACHE.delete(tenantKey({ orgId }, "plan"));
}
