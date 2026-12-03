import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { existsSync } from "node:fs";
import { defineConfig } from "vitest/config";

// The tests read and write real Postgres: your Neon dev branch (DATABASE_URL in
// .env), never the step-05 branch. Each test company is deleted afterwards.
if (existsSync(".env")) process.loadEnvFile(".env");
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl || databaseUrl.includes("USER:PASSWORD")) {
  throw new Error("Set DATABASE_URL in .env to your Neon dev branch (see .env.example), then run yarn db:migrate.");
}

// Run the tests inside the Workers runtime (workerd), using the same wrangler
// config as `yarn dev` and `yarn deploy`, against a fresh local D1 and the Neon dev branch.
export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          // Test-only values, so tests never use your real secret.
          BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
          BETTER_AUTH_URL: "http://localhost:8787",
          // The tests sign up many users from one address in seconds.
          AUTH_RATE_LIMIT: "off",
          DATABASE_URL: databaseUrl,
          // The auth schema, applied to the test D1 by test/setup.ts.
          TEST_MIGRATIONS: await readD1Migrations("./migrations"),
        },
      },
    })),
  ],
  test: {
    setupFiles: ["./test/setup.ts"],
    // The first request in a file also starts workerd, which can take several
    // seconds on a cold machine; 5s (the default) made the first test flaky.
    testTimeout: 15_000,
  },
});
