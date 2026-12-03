import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Run the tests inside the Workers runtime (workerd), using the same wrangler
// config as `yarn dev` and `yarn deploy`, against a fresh local D1 and KV.
export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          // Test-only values, so tests never need (or read) your .dev.vars.
          BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
          BETTER_AUTH_URL: "http://localhost:8787",
          // The tests sign up many users from one address in seconds.
          AUTH_RATE_LIMIT: "off",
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
