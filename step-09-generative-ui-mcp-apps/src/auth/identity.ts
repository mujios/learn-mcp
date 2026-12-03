/** Helpers for IDs from Better Auth. The per-request caller is a TenantContext (src/tenant). */

/** Better Auth IDs are URL-safe; anything else must never reach a storage key. */
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function isSafeId(value: unknown): value is string {
  return typeof value === "string" && SAFE_ID.test(value);
}
