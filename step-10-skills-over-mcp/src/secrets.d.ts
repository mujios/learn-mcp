/**
 * Secrets the Worker reads. `wrangler types` only sees secrets that are in a
 * local .env, so they are declared here too, and the types don't depend on
 * whether you have a .env yet. Set them with `npx wrangler secret put <NAME>`.
 */
declare namespace Cloudflare {
  interface Env {
    BETTER_AUTH_SECRET: string;
  }
}
