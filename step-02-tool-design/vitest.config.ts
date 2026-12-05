import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Run the tests inside the Workers runtime (workerd), using the same
// wrangler config as `yarn dev` and `yarn deploy`.
export default defineConfig({
  plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" } })],
  // The first request starts the Worker (loading the MCP SDK), which can take
  // more than Vitest's default 5 seconds on a slow or busy machine.
  test: { testTimeout: 60_000 },
});
