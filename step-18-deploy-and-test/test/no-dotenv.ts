// Imported FIRST by vitest.config.ts, before the Cloudflare plugin loads:
// the Worker under test must never read .env (it holds production strings and
// secrets). It gets only the bindings vitest.config.ts sets, so a test run is
// the same on every machine and in CI. Wrangler reads this flag when it loads.
process.env.CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV = "false";
