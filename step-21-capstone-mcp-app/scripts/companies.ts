/**
 * Finding a user's companies and where each one's data lives, for the
 * operator scripts (yarn db:seed, yarn billing:set-plan). Never used by the Worker:
 * tools never take a company ID.
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { withTransaction } from "../src/db/postgres.ts";
import { type Stage, type Target, dedicatedTargets, wranglerTarget } from "./database-url.ts";

export type Company = { id: string; name: string };

// The binding, not a database name: with --env staging, Wrangler resolves it to
// the staging Worker's own sign-in database.
const AUTH_BINDING = "AUTH_DB";
// d1 execute has no query parameters, so the email goes into the SQL text.
// Only a plain address is accepted, so it can't carry a quote or anything else.
const EMAIL = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

export function parseEmail(value: string | undefined): string | null {
  const email = value?.trim().toLowerCase() ?? "";
  return EMAIL.test(email) ? email : null;
}

/** The companies where this account is an admin, from the auth database (D1), through Wrangler, without a shell. */
export function findAdminCompanies(email: string, stage: Stage): Company[] {
  if (parseEmail(email) !== email) throw new Error("Not a plain email address");
  const query =
    'SELECT o."id" AS id, o."name" AS name FROM "member" m ' +
    'JOIN "user" u ON u."id" = m."userId" JOIN "organization" o ON o."id" = m."organizationId" ' +
    `WHERE lower(u."email") = '${email}' AND m."role" = 'admin'`;
  const wrangler = fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url));
  const result = spawnSync(
    process.execPath,
    [wrangler, "d1", "execute", AUTH_BINDING, ...wranglerTarget(stage), "--json", "--command", query],
    { encoding: "utf8" },
  );
  if (result.status !== 0) throw new Error(`wrangler d1 execute failed:\n${result.stderr}`);
  const [first] = JSON.parse(result.stdout) as { results: Company[] }[];
  return first?.results ?? [];
}

/** Where a company's rows live: the shared database, or its dedicated one (owner URLs). */
export async function companyDatabase(
  target: Target,
  orgId: string,
): Promise<{ url: string; binding: string | null }> {
  // The tenants directory is in the shared database.
  const [placement] = await withTransaction(target.url, (query) =>
    query<{ database_binding: string | null }>("SELECT database_binding FROM tenants WHERE org_id = $1", [orgId]),
  );
  const binding = placement?.database_binding ?? null;
  if (binding === null) return { url: target.url, binding };
  const dedicated = dedicatedTargets(target.name).find((d) => d.binding === binding);
  if (dedicated === undefined) throw new Error(`No owner URL for ${binding} in .env`);
  return { url: dedicated.url, binding };
}
