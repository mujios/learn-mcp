import { isSafeId } from "../auth/identity.ts";
import { type Query, withTransaction } from "./postgres.ts";

/** Where a database call goes, and for which company (from the verified token). Built by the tenant router. */
export type TenantConnection = {
  /** The database's connection string (stockroom_app, the least-privilege role), from a secret. */
  connectionString: string;
  /** The company, from the verified access token. Never from tool input. */
  orgId: string;
};

/**
 * The ONLY way tools reach the business database. It opens a transaction,
 * sets app.tenant_id to the caller's company, runs the tool's queries and
 * commits. Row-level security reads app.tenant_id, so every statement inside
 * sees and writes only that company's rows, even one that forgot its WHERE.
 *
 * set_config(..., true) is "local": it lasts only until this transaction ends.
 * That matters with a connection pool: the next request on the same pooled
 * connection starts with no company set, and so sees nothing.
 *
 * Reads run READ ONLY, so a read tool can't write even by mistake.
 */
export async function forTenant<T>(
  ctx: TenantConnection,
  work: (query: Query) => Promise<T>,
  { readOnly = true }: { readOnly?: boolean } = {},
): Promise<T> {
  if (!isSafeId(ctx.orgId)) throw new Error("forTenant needs a verified company ID");
  return withTransaction(
    ctx.connectionString,
    async (query) => {
      // A parameter, never string-building: the company ID is data, not SQL.
      await query("SELECT set_config('app.tenant_id', $1, true)", [ctx.orgId]);
      return work(query);
    },
    { readOnly },
  );
}
