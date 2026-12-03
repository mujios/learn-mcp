/**
 * Picks the Neon connection string for a script, from .env:
 *   (default)       DATABASE_URL, the step-14-dev branch
 *   --production    DATABASE_URL_PRODUCTION, the step-14 branch the deployed Worker uses
 *
 * The values are never printed: only the Neon endpoint name, which identifies
 * the branch without revealing the password.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";

export type Target = { name: "dev" | "production"; url: string; endpoint: string };

const PLACEHOLDER = "PASSWORD@HOST";

function endpointOf(url: string): string {
  return new URL(url).hostname.split(".")[0]?.replace(/-pooler$/, "") ?? "unknown";
}

function read(name: string): string {
  const value = process.env[name];
  if (!value || value.includes(PLACEHOLDER)) {
    throw new Error(`${name} is not set. Copy .env.example to .env and fill it in.`);
  }
  return value;
}

export function databaseTarget(argv: readonly string[] = process.argv): Target {
  if (existsSync(".env")) process.loadEnvFile(".env");
  const production = argv.includes("--production");
  const dev = read("DATABASE_URL");
  if (!production) return { name: "dev", url: dev, endpoint: endpointOf(dev) };

  const url = read("DATABASE_URL_PRODUCTION");
  // Each Neon branch has its own endpoint. The same endpoint twice means both
  // strings point at one branch, so "dev" experiments would hit production.
  if (endpointOf(url) === endpointOf(dev)) {
    throw new Error(
      "DATABASE_URL and DATABASE_URL_PRODUCTION point at the same Neon branch " +
        `(${endpointOf(url)}). Copy each one from its own branch (step-14-dev and step-14).`,
    );
  }
  return { name: "production", url, endpoint: endpointOf(url) };
}

/** A dedicated tenant database: its Hyperdrive binding, and the owner's URL for it. */
export type DedicatedTarget = { binding: string; database: string; url: string; endpoint: string };

const BINDING = /^HYPERDRIVE_[A-Z0-9_]+$/;

/** HYPERDRIVE_ENTERPRISE_1 -> stockroom_enterprise_1: one database per dedicated binding. */
export function databaseNameFor(binding: string): string {
  if (!BINDING.test(binding) || binding === "HYPERDRIVE") throw new Error(`Not a dedicated binding: ${binding}`);
  return `stockroom_${binding.slice("HYPERDRIVE_".length).toLowerCase()}`;
}

/** The .env name holding the owner's URL for a dedicated database. */
export function ownerUrlName(binding: string, target: Target["name"]): string {
  return target === "production" ? `DATABASE_URL_PRODUCTION_${binding}` : `DATABASE_URL_${binding}`;
}

/** Every dedicated database .env knows about, for one branch. */
export function dedicatedTargets(target: Target["name"]): DedicatedTarget[] {
  const prefix = target === "production" ? "DATABASE_URL_PRODUCTION_" : "DATABASE_URL_";
  return Object.keys(process.env)
    .filter((name) => name.startsWith(prefix) && BINDING.test(name.slice(prefix.length)))
    .sort()
    .map((name) => {
      const binding = name.slice(prefix.length);
      const url = read(name);
      return { binding, database: databaseNameFor(binding), url, endpoint: endpointOf(url) };
    });
}

/** Sets NAME=value in .env, replacing the line if it's there. Never prints the value. */
export function setEnvLine(name: string, value: string): void {
  const envFile = ".env";
  const lines = existsSync(envFile) ? readFileSync(envFile, "utf8").split(/\r?\n/) : [];
  const line = `${name}=${value}`;
  const index = lines.findIndex((l) => l.startsWith(`${name}=`));
  if (index === -1) lines.push(line);
  else lines[index] = line;
  writeFileSync(envFile, `${lines.join("\n").replace(/\n+$/, "")}\n`);
  process.env[name] = value;
}

const LOCAL_PREFIX = "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE";

/**
 * Step 11 has no Hyperdrive: the Worker reads its stockroom_app strings from
 * APP_DATABASE_URL and APP_DATABASE_URL_<NAME> (secrets in production, .env
 * for yarn dev). The scripts keep writing the older local names too, because
 * the eval and explain scripts read them, and mirror them here for yarn dev.
 */
export function mirrorForWorker(name: string, value: string): void {
  if (!name.startsWith(LOCAL_PREFIX)) return;
  setEnvLine(`APP_DATABASE_URL${name.slice(LOCAL_PREFIX.length)}`, value);
}
