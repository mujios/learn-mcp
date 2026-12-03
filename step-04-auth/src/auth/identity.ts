import type { Role } from "./options";

/**
 * Who is calling, resolved once per request from the verified token plus a
 * fresh membership lookup. Tools receive this; they never take a user or
 * company ID as an argument.
 */
export type Identity = {
  userId: string;
  /** The company chosen when the user connected (from the token). */
  orgId: string;
  companyName: string;
  /** The user's current role in that company (from the database, not the token). */
  role: Role;
};

/** Better Auth IDs are URL-safe; anything else must never reach a storage key. */
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function isSafeId(value: unknown): value is string {
  return typeof value === "string" && SAFE_ID.test(value);
}

export function isIdentity(value: unknown): value is Identity {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    isSafeId(v.userId) &&
    isSafeId(v.orgId) &&
    typeof v.companyName === "string" &&
    (v.role === "member" || v.role === "admin")
  );
}
