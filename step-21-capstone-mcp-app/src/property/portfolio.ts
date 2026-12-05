/**
 * Properties, units and renters: the portfolio. Plain SQL we wrote and
 * reviewed; every statement takes the company ($1) from the verified context
 * and also runs under row-level security (two guards).
 *
 * "Renter" in code, "tenant" to people: in this codebase a tenant is a
 * customer company (multi-tenancy), so the person renting a unit is a renter.
 */
import type { Query } from "../db/postgres";

export type PropertySummary = { property_id: number; name: string; city: string; kind: string; units: number; occupied: number };
export type UnitRow = {
  unit_id: number;
  property: string;
  label: string;
  bedrooms: number | null;
  area_sqft: number | null;
  asking_rent: number;
  lease_id: number | null;
  tenant: string | null;
  monthly_rent: number | null;
};
export type RenterRow = { renter_id: number; full_name: string; email: string | null; phone: string | null; unit: string | null };

/** Text for ILIKE ... ESCAPE '\': a % or _ the user typed matches itself, not "anything". */
export const likeText = (text: string | null | undefined) => (text ? text.replace(/[\\%_]/g, (c) => `\\${c}`) : null);

export async function listProperties(q: Query, orgId: string): Promise<PropertySummary[]> {
  return q<PropertySummary>(
    `SELECT p.property_id::int, p.name, p.city, p.kind,
            count(u.unit_id)::int AS units,
            count(l.lease_id)::int AS occupied
     FROM properties p
     LEFT JOIN units u ON u.org_id = p.org_id AND u.property_id = p.property_id
     LEFT JOIN leases l ON l.org_id = u.org_id AND l.unit_id = u.unit_id AND l.status = 'active'
     WHERE p.org_id = $1
     GROUP BY p.property_id, p.name, p.city, p.kind ORDER BY p.name`,
    [orgId],
  );
}

/** Units with who rents them now (if anyone). Occupancy comes from the active lease. */
export async function listUnits(q: Query, orgId: string, filter: { property?: string | null; vacantOnly?: boolean } = {}): Promise<UnitRow[]> {
  return q<UnitRow>(
    `SELECT u.unit_id::int, p.name AS property, u.label, u.bedrooms, u.area_sqft, u.asking_rent::float8,
            l.lease_id::int, r.full_name AS tenant, l.monthly_rent::float8
     FROM units u
     JOIN properties p ON p.org_id = u.org_id AND p.property_id = u.property_id
     LEFT JOIN leases l ON l.org_id = u.org_id AND l.unit_id = u.unit_id AND l.status = 'active'
     LEFT JOIN renters r ON r.org_id = l.org_id AND r.renter_id = l.renter_id
     WHERE u.org_id = $1
       AND ($2::text IS NULL OR p.name ILIKE '%' || $2 || '%' ESCAPE '\\')
       AND (NOT $3 OR l.lease_id IS NULL)
     ORDER BY p.name, u.label`,
    [orgId, likeText(filter.property), filter.vacantOnly ?? false],
  );
}

/**
 * A unit by its label ("A-101"), and the property name when labels repeat
 * across properties. Returns the matches, so the caller can ask which one.
 */
export async function findUnits(q: Query, orgId: string, label: string, property?: string | null): Promise<UnitRow[]> {
  return (await listUnits(q, orgId, { property })).filter((u) => u.label.toLowerCase() === label.trim().toLowerCase());
}

export async function listRenters(q: Query, orgId: string, search: string | null, limit: number): Promise<RenterRow[]> {
  return q<RenterRow>(
    `SELECT r.renter_id::int, r.full_name, r.email, r.phone,
            (SELECT p.name || ' ' || u.label FROM leases l
               JOIN units u ON u.org_id = l.org_id AND u.unit_id = l.unit_id
               JOIN properties p ON p.org_id = u.org_id AND p.property_id = u.property_id
              WHERE l.org_id = r.org_id AND l.renter_id = r.renter_id AND l.status = 'active' LIMIT 1) AS unit
     FROM renters r
     WHERE r.org_id = $1 AND ($2::text IS NULL OR r.full_name ILIKE '%' || $2 || '%' ESCAPE '\\' OR r.email ILIKE '%' || $2 || '%' ESCAPE '\\')
     ORDER BY r.full_name LIMIT $3`,
    [orgId, likeText(search), limit],
  );
}

export async function addProperty(q: Query, orgId: string, p: { name: string; address: string; city: string; kind: string }): Promise<number> {
  const [row] = await q<{ property_id: number }>(
    "INSERT INTO properties (org_id, name, address, city, kind) VALUES ($1, $2, $3, $4, $5) RETURNING property_id::int",
    [orgId, p.name, p.address, p.city, p.kind],
  );
  return row!.property_id;
}

export async function findPropertyId(q: Query, orgId: string, name: string): Promise<number | null> {
  const [row] = await q<{ property_id: number }>("SELECT property_id::int FROM properties WHERE org_id = $1 AND lower(name) = lower($2)", [orgId, name.trim()]);
  return row?.property_id ?? null;
}

export async function countUnits(q: Query, orgId: string): Promise<number> {
  const [row] = await q<{ n: number }>("SELECT count(*)::int AS n FROM units WHERE org_id = $1", [orgId]);
  return row?.n ?? 0;
}

export async function addUnit(
  q: Query,
  orgId: string,
  u: { propertyId: number; label: string; bedrooms: number | null; areaSqft: number | null; askingRent: number },
): Promise<number> {
  const [row] = await q<{ unit_id: number }>(
    `INSERT INTO units (org_id, property_id, label, bedrooms, area_sqft, asking_rent) VALUES ($1, $2, $3, $4, $5, $6) RETURNING unit_id::int`,
    [orgId, u.propertyId, u.label, u.bedrooms, u.areaSqft, u.askingRent],
  );
  return row!.unit_id;
}

export async function addRenter(
  q: Query,
  orgId: string,
  r: { fullName: string; email: string | null; phone: string | null; notes: string | null },
): Promise<number> {
  const [row] = await q<{ renter_id: number }>(
    "INSERT INTO renters (org_id, full_name, email, phone, notes) VALUES ($1, $2, $3, $4, $5) RETURNING renter_id::int",
    [orgId, r.fullName, r.email, r.phone, r.notes],
  );
  return row!.renter_id;
}

export async function findRenters(q: Query, orgId: string, nameOrEmail: string): Promise<{ renter_id: number; full_name: string }[]> {
  return q<{ renter_id: number; full_name: string }>(
    "SELECT renter_id::int, full_name FROM renters WHERE org_id = $1 AND (lower(full_name) = lower($2) OR email = lower($2))",
    [orgId, nameOrEmail.trim()],
  );
}

/** Postgres's "unique violation": a rule the database enforces (one active lease per unit, etc.). */
export const isUniqueViolation = (error: unknown) => (error as { code?: string })?.code === "23505";
