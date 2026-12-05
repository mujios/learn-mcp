import "./test/no-dotenv";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { existsSync } from "node:fs";
import { defineConfig } from "vitest/config";

// The tests read and write real Postgres: a throwaway local one (CI, Docker) or
// your Neon dev branch, never the step-17 branch. Each test company is deleted
// afterwards. They connect twice:
//   as the owner (DATABASE_URL), to set up and check data, bypassing RLS
//   as stockroom_app (the local Hyperdrive string), exactly as the Worker does
// test-database.env (yarn db:setup:test, a throwaway local Postgres) if it
// exists, else .env and your Neon dev branch. In CI the job sets them.
if (existsSync("test-database.env")) process.loadEnvFile("test-database.env");
else if (existsSync(".env")) process.loadEnvFile(".env");
const ownerUrl = process.env.DATABASE_URL;
const appUrl = process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE;
// The enterprise test company's own database (yarn db:create-dedicated --binding HYPERDRIVE_ENTERPRISE_1).
const dedicatedOwnerUrl = process.env.DATABASE_URL_HYPERDRIVE_ENTERPRISE_1;
const dedicatedAppUrl = process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE_1;
for (const [name, value] of Object.entries({
  DATABASE_URL: ownerUrl,
  CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: appUrl,
  DATABASE_URL_HYPERDRIVE_ENTERPRISE_1: dedicatedOwnerUrl,
  CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE_1: dedicatedAppUrl,
})) {
  if (!value || value.includes("PASSWORD@HOST")) {
    throw new Error(`Set ${name}: run yarn db:setup:test against a local Postgres, or fill in .env (see .env.example).`);
  }
}

// Run the tests inside the Workers runtime (workerd), using the same wrangler
// config as `yarn dev` and `yarn deploy`, against a fresh local D1 and the test Postgres.
export default defineConfig({
  // Vite reads .env files from envDir; the root .env holds production strings, so
  // point it at a folder without one. The tests get their values from the bindings below.
  envDir: "./test",
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      // The tests use the deterministic test embedder, never Workers AI, so no
      // remote binding and no Cloudflare login: CI runs them without credentials.
      remoteBindings: false,
      miniflare: {
        bindings: {
          // Test-only values, so tests never use your real secret.
          BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
          CONFIRMATION_KEY: "test-only-confirmation-key-not-used-anywhere-else-0123456789",
          // Stripe (step 20): fake test-mode values. The tests intercept every
          // call to api.stripe.com, and sign webhooks with this secret.
          STRIPE_SECRET_KEY: "sk_test_only_for_tests_never_sent_anywhere",
          STRIPE_WEBHOOK_SECRET: "whsec_test_only_for_tests_0123456789abcdef",
          BETTER_AUTH_URL: "http://localhost:8787",
          // The tests sign up many users from one address in seconds.
          AUTH_RATE_LIMIT: "off",
          // The deterministic test embedder: no network, no cost, same vector every run.
          EMBEDDER: "test",
          OWNER_DATABASE_URL: ownerUrl as string,
          // The Worker's database secrets, pointed at the dev branch as stockroom_app.
          APP_DATABASE_URL: appUrl as string,
          APP_DATABASE_URL_ENTERPRISE_1: dedicatedAppUrl as string,
          OWNER_DATABASE_URL_ENTERPRISE_1: dedicatedOwnerUrl as string,
          // The auth schema, applied to the test D1 by test/setup.ts.
          TEST_MIGRATIONS: await readD1Migrations("./migrations"),
        },

      },
    })),
  ],
  test: {
    setupFiles: ["./test/setup.ts"],
    // Against Neon from here, every database call opens a fresh connection
    // (2.5 to 5 seconds: TLS, password check, Neon waking up). Against the
    // local test Postgres it is milliseconds; the limits cover both.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
