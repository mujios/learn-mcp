import { ROLES, type Role } from "./options";

/**
 * Plain SQL over Better Auth's tables in D1. Membership and role are read on
 * every MCP request, so removing someone from a company, or demoting them,
 * takes effect on their very next call, whatever their token says.
 */

/** The companies a user belongs to, oldest membership first. */
export async function listCompanyIds(db: D1Database, userId: string): Promise<string[]> {
  const { results } = await db
    .prepare('SELECT "organizationId" FROM "member" WHERE "userId" = ? ORDER BY "createdAt"')
    .bind(userId)
    .all<{ organizationId: string }>();
  return results.map((row) => row.organizationId);
}

export type Membership = { role: Role; companyName: string };

/** The user's current role in one company, or null if they are not a member. */
export async function findMembership(
  db: D1Database,
  userId: string,
  orgId: string,
): Promise<Membership | null> {
  const row = await db
    .prepare(
      'SELECT m."role" AS role, o."name" AS companyName FROM "member" m ' +
        'JOIN "organization" o ON o."id" = m."organizationId" ' +
        'WHERE m."userId" = ? AND m."organizationId" = ?',
    )
    .bind(userId, orgId)
    .first<{ role: string; companyName: string }>();
  if (row === null) return null;
  return { role: toRole(row.role), companyName: row.companyName };
}

export type CompanyMember = { name: string; email: string; role: Role; joinedAt: string };

/** Members of one company, for admins. Capped so a big company can't flood the model. */
export async function listCompanyMembers(
  db: D1Database,
  orgId: string,
  limit: number,
): Promise<CompanyMember[]> {
  const { results } = await db
    .prepare(
      'SELECT u."name" AS name, u."email" AS email, m."role" AS role, m."createdAt" AS joinedAt ' +
        'FROM "member" m JOIN "user" u ON u."id" = m."userId" ' +
        'WHERE m."organizationId" = ? ORDER BY m."createdAt" LIMIT ?',
    )
    .bind(orgId, limit)
    .all<{ name: string; email: string; role: string; joinedAt: string | number }>();
  return results.map((row) => ({
    name: row.name,
    email: row.email,
    role: toRole(row.role),
    joinedAt: new Date(row.joinedAt).toISOString(),
  }));
}

/**
 * Better Auth's organization plugin also knows "owner". We never create
 * owners (creatorRole is admin), so anything unexpected gets the least
 * privilege rather than the most.
 */
function toRole(value: string): Role {
  return (ROLES as readonly string[]).includes(value) ? (value as Role) : "member";
}

/**
 * Has a company registered an SSO provider for this email domain? With
 * domain verification on, only providers that proved (by DNS) they own the
 * domain count: otherwise any admin could register gmail.com and block
 * everyone's password sign-up. A provider's "domain" may list several,
 * separated by commas; they are compared exactly, never as a LIKE pattern.
 */
export async function ssoProviderExistsForDomain(
  db: D1Database,
  domain: string,
  { verifiedOnly }: { verifiedOnly: boolean },
): Promise<boolean> {
  const wanted = domain.trim().toLowerCase();
  const { results } = await db
    .prepare(
      'SELECT "domain" FROM "ssoProvider" WHERE instr(lower("domain"), ?) > 0' +
        (verifiedOnly ? ' AND "domainVerified" = 1' : ''),
    )
    .bind(wanted)
    .all<{ domain: string }>();
  return results.some((row) =>
    row.domain
      .toLowerCase()
      .split(",")
      .map((d) => d.trim())
      .includes(wanted),
  );
}

export type MyCompany = { id: string; name: string; role: Role };

/** Every company this user belongs to, with their role in each, oldest first. */
export async function listMyCompanies(db: D1Database, userId: string): Promise<MyCompany[]> {
  const { results } = await db
    .prepare(
      'SELECT o."id" AS id, o."name" AS name, m."role" AS role FROM "member" m ' +
        'JOIN "organization" o ON o."id" = m."organizationId" ' +
        'WHERE m."userId" = ? ORDER BY m."createdAt"',
    )
    .bind(userId)
    .all<{ id: string; name: string; role: string }>();
  return results.map((row) => ({ id: row.id, name: row.name, role: toRole(row.role) }));
}

/** A member of one company, found by email (case-insensitive), or null. */
export async function findMemberByEmail(
  db: D1Database,
  orgId: string,
  email: string,
): Promise<{ userId: string; name: string; role: Role } | null> {
  const row = await db
    .prepare(
      'SELECT u."id" AS userId, u."name" AS name, m."role" AS role FROM "member" m ' +
        'JOIN "user" u ON u."id" = m."userId" ' +
        'WHERE m."organizationId" = ? AND lower(u."email") = lower(?)',
    )
    .bind(orgId, email)
    .first<{ userId: string; name: string; role: string }>();
  return row === null ? null : { userId: row.userId, name: row.name, role: toRole(row.role) };
}

/** How many admins a company has: it must never drop to zero. */
export async function countAdmins(db: D1Database, orgId: string): Promise<number> {
  const row = await db
    .prepare('SELECT count(*) AS n FROM "member" WHERE "organizationId" = ? AND "role" = \'admin\'')
    .bind(orgId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}
