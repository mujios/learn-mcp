import { env } from "cloudflare:workers";
import { DEMO_ORG_ID, copyDemoCompany, copyDemoCompanyAcross } from "../src/db/demo";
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

/** Gives a test company the demo sales, in the shared database or its own dedicated one. */
export async function seedCompany(orgId: string, database: DatabaseBinding = SHARED_DATABASE): Promise<void> {
  if (database === SHARED_DATABASE) {
    await asOwner((query) => copyDemoCompany(query, orgId));
    return;
  }
  await asOwner((shared) => asOwner((dedicated) => copyDemoCompanyAcross(shared, dedicated, orgId), database));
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

const COMPANY_TABLES = [
  "stripe_events", "checkout_sessions", "company_plans", "audit_log", "events", "event_subscribers", "sales_reports", "import_rows", "imports", "policy_passages", "policy_documents", "order_items", "orders", "customers", "products", "categories",
  "staging.flat_sales", "company_settings", "company_playbooks", "tenants",
];

/** Deletes everything test companies own, children first, in every database. Never the demo company. */
export async function deleteCompanies(orgIds: string[]): Promise<void> {
  const ids = orgIds.filter((id) => id !== DEMO_ORG_ID);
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
