import type { Query } from "../db/postgres";
import { inSpan } from "../observability/trace";
import { forTenant } from "../db/tenant";
import {
  type DatabaseBinding,
  SHARED_DATABASE,
  type TenantContext,
  type Tier,
  isDedicatedDatabase,
  tenantKey,
} from "./context";

/**
 * The tenant router: the ONE place that turns a company into a database
 * connection. Tools get a TenantDatabase and call run(); they never see a
 * connection string, a binding name or a tier, so tool code is the same for
 * a shared-tier company and an enterprise one.
 *
 * Shared tier: the shared database, one database for many companies,
 *   kept apart by row-level security (step 6).
 * Enterprise tier: the company's own Neon database. forTenant still sets the
 *   company, and the same RLS policies are there too, so even a dedicated
 *   database checks who is asking.
 *
 * From step 11 the Worker connects to Neon directly, not through Hyperdrive:
 * the Cloudflare account's free plan allows 10 Hyperdrive configs, and steps
 * 6 to 10 use them (see NOTES.md). Each database's stockroom_app connection
 * string is a Worker secret, pointing at Neon's connection pooler, which
 * pools connections the way Hyperdrive did. The database names below
 * ("HYPERDRIVE", "HYPERDRIVE_ENTERPRISE_1") stay as they were, because the
 * tenants directory stores them.
 */
export type TenantDatabase = {
  run<T>(work: (query: Query) => Promise<T>, options?: { readOnly?: boolean }): Promise<T>;
};

/** Which secret holds each database's stockroom_app connection string. */
const CONNECTION_SECRETS = {
  HYPERDRIVE: "APP_DATABASE_URL",
  HYPERDRIVE_ENTERPRISE_1: "APP_DATABASE_URL_ENTERPRISE_1",
} as const satisfies Record<DatabaseBinding, keyof Env>;

export function databaseFor(env: Env, ctx: Pick<TenantContext, "orgId" | "database">): TenantDatabase {
  const connectionString = env[CONNECTION_SECRETS[ctx.database]];
  if (typeof connectionString !== "string" || connectionString === "") {
    // Fail closed: never fall back to the shared database for a company that
    // is meant to be somewhere else.
    throw new Error(`No connection string for database ${ctx.database}`);
  }
  const connection = { connectionString, orgId: ctx.orgId };
  // One span per transaction (step 17): which database, for which company. Never the SQL's values.
  return {
    run: (work, options) =>
      inSpan(
        "postgres transaction",
        { "db.system": "postgresql", "db.namespace": ctx.database, "org.id": ctx.orgId, "db.read_only": options?.readOnly !== false },
        () => forTenant(connection, work, options),
      ),
  };
}

export type Placement = { tier: Tier; database: DatabaseBinding };

const SHARED_PLACEMENT: Placement = { tier: "shared", database: SHARED_DATABASE };
/** KV's shortest expiry. Moving a company between tiers is rare, and the script clears this. */
const PLACEMENT_CACHE_SECONDS = 60;

/**
 * Where a company's data lives. The directory (the tenants table) is in the
 * shared database; a company with no row there is on the shared tier. The
 * answer is cached in KV under org:<orgId>:placement, since it rarely changes
 * and every request needs it.
 */
export async function findPlacement(env: Env, orgId: string): Promise<Placement> {
  const key = tenantKey({ orgId }, "placement");
  const cached = await env.CACHE.get<Placement>(key, "json");
  if (cached !== null && isPlacement(cached)) return cached;

  const [row] = await databaseFor(env, { orgId, database: SHARED_DATABASE }).run((query) =>
    query<{ tier: string; database_binding: string | null }>(
      "SELECT tier, database_binding FROM tenants WHERE org_id = $1",
      [orgId],
    ),
  );
  let placement = SHARED_PLACEMENT;
  if (row?.tier === "enterprise") {
    if (!isDedicatedDatabase(row.database_binding)) {
      throw new Error(`Company is on the enterprise tier but its database binding is unknown`);
    }
    placement = { tier: "enterprise", database: row.database_binding };
  }
  await env.CACHE.put(key, JSON.stringify(placement), { expirationTtl: PLACEMENT_CACHE_SECONDS });
  return placement;
}

function isPlacement(value: Placement): boolean {
  return (
    (value.tier === "shared" && value.database === SHARED_DATABASE) ||
    (value.tier === "enterprise" && isDedicatedDatabase(value.database))
  );
}
