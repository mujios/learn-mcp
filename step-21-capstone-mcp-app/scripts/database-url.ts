/**
 * Picks the Neon connection string for a script, from .env. Three stages (step 18):
 *   (default)       DATABASE_URL, the shared dev branch (yarn dev, experiments)
 *   --staging       DATABASE_URL_STAGING, the step-18-staging branch (the staging Worker)
 *   --production    DATABASE_URL_PRODUCTION, the step-18 branch (the production Worker)
 * Every name a stage writes carries its suffix (_STAGING, _PRODUCTION), so one
 * stage's strings can never be mistaken for another's.
 *
 * The values are never printed: only the Neon endpoint name, which identifies
 * the branch without revealing the password.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";

export type Stage = "dev" | "staging" | "production";
export type Target = { name: Stage; url: string; endpoint: string };

/** Which stage a script runs against, from its flags. */
export function stageOf(argv: readonly string[] = process.argv): Stage {
  const staging = argv.includes("--staging");
  const production = argv.includes("--production");
  if (staging && production) throw new Error("Pass --staging or --production, not both.");
  return production ? "production" : staging ? "staging" : "dev";
}

/** The suffix on every .env name for a stage. */
export function stageSuffix(stage: Stage): string {
  return stage === "production" ? "_PRODUCTION" : stage === "staging" ? "_STAGING" : "";
}

/** Wrangler flags that reach a stage's D1 and KV: local files, or the remote Worker (and its environment). */
export function wranglerTarget(stage: Stage): string[] {
  if (stage === "dev") return ["--local"];
  return stage === "staging" ? ["--remote", "--env", "staging"] : ["--remote"];
}

/** The .env name of stockroom_app's string for a stage (and a dedicated database, if given). */
export function appUrlName(stage: Stage, binding?: string): string {
  if (stage === "dev") return binding ? `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${binding}` : "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE";
  return `APP_DATABASE_URL${stageSuffix(stage)}${binding ? `_${binding}` : ""}`;
}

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
  const stage = stageOf(argv);
  const dev = read("DATABASE_URL");
  if (stage === "dev") return { name: "dev", url: dev, endpoint: endpointOf(dev) };

  const name = `DATABASE_URL${stageSuffix(stage)}`;
  const url = read(name);
  // Each Neon branch has its own endpoint. The same endpoint twice means two
  // stages share one branch: dev experiments, or staging tests, would hit
  // production. Refuse rather than guess.
  const others = (["dev", "staging", "production"] as const).filter((s) => s !== stage);
  for (const other of others) {
    const otherUrl = process.env[other === "dev" ? "DATABASE_URL" : `DATABASE_URL${stageSuffix(other)}`];
    if (otherUrl && endpointOf(otherUrl) === endpointOf(url)) {
      throw new Error(`${name} points at the same Neon branch as the ${other} stage (${endpointOf(url)}). Each stage needs its own branch.`);
    }
  }
  return { name: stage, url, endpoint: endpointOf(url) };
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
  return `DATABASE_URL${stageSuffix(target)}_${binding}`;
}

/** Every dedicated database .env knows about, for one branch. */
export function dedicatedTargets(target: Target["name"]): DedicatedTarget[] {
  const prefix = `DATABASE_URL${stageSuffix(target)}_`;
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
