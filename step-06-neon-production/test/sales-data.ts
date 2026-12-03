import { env } from "cloudflare:workers";
import { DEMO_ORG_ID, copyDemoCompany } from "../src/db/demo";
import { type Query, withTransaction } from "../src/db/postgres";
import { forTenant } from "../src/db/tenant";

declare global {
  namespace Cloudflare {
    interface Env {
      /** The OWNER role on the dev branch: test setup and checks only. The Worker never has it. */
      OWNER_DATABASE_URL: string;
    }
  }
}

/** One statement as the owner (it bypasses row-level security), in its own transaction. */
export const ownerQuery: Query = (text, params) =>
  withTransaction(env.OWNER_DATABASE_URL, (query) => query(text, params));

/** Work as the owner, which sees every company: the view a missing WHERE clause would get. */
export const asOwner = <T>(work: (query: Query) => Promise<T>) => withTransaction(env.OWNER_DATABASE_URL, work);

/** Work as stockroom_app inside forTenant: exactly what a tool gets. */
export const asCompany = <T>(orgId: string, work: (query: Query) => Promise<T>, readOnly = true) =>
  forTenant({ connectionString: env.HYPERDRIVE.connectionString, orgId }, work, { readOnly });

/** Work as stockroom_app with NO company set: what a query outside forTenant gets. */
export const asAppWithoutCompany = <T>(work: (query: Query) => Promise<T>) =>
  withTransaction(env.HYPERDRIVE.connectionString, work);

/** Gives a test company the demo sales. */
export async function seedCompany(orgId: string): Promise<void> {
  await asOwner((query) => copyDemoCompany(query, orgId));
}

/** Deletes everything a test company owns, children first. Never the demo company. */
export async function deleteCompanies(orgIds: string[]): Promise<void> {
  const ids = orgIds.filter((id) => id !== DEMO_ORG_ID);
  if (ids.length === 0) return;
  await asOwner(async (query) => {
    for (const table of ["order_items", "orders", "customers", "products", "categories", "staging.flat_sales"]) {
      await query(`DELETE FROM ${table} WHERE org_id = ANY($1)`, [ids]);
    }
  });
}
