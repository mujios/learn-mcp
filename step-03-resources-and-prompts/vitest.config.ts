import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Run the tests inside the Workers runtime (workerd), using the same
// wrangler config as `yarn dev` and `yarn deploy`.
export default defineConfig({
  plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" } })],
  // The first request in a file also starts workerd, which can take several
  // seconds on a cold machine; 5s (the default) made the first test flaky.
  test: { testTimeout: 15_000 },
});
