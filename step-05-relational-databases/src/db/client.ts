import { neon, type NeonQueryFunction } from "@neondatabase/serverless";

/** Runs one parameterized SQL statement over HTTPS. */
export type Sql = NeonQueryFunction<false, false>;

/**
 * Neon's HTTP driver: each query is one HTTPS request, so nothing has to stay
 * open between requests, which suits a Worker. Creating it is cheap and holds
 * no connection, so we make one per request rather than share one.
 * (Step 6 moves to Hyperdrive, which pools real Postgres connections.)
 */
export function createSql(databaseUrl: string): Sql {
  return neon(databaseUrl);
}
