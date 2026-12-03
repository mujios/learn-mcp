/**
 * Picks the Neon connection string for a script, from .env:
 *   (default)       DATABASE_URL, the step-06-dev branch
 *   --production    DATABASE_URL_PRODUCTION, the step-06 branch the deployed Worker uses
 *
 * The values are never printed: only the Neon endpoint name, which identifies
 * the branch without revealing the password.
 */
import { existsSync } from "node:fs";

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
        `(${endpointOf(url)}). Copy each one from its own branch (step-06-dev and step-06).`,
    );
  }
  return { name: "production", url, endpoint: endpointOf(url) };
}
