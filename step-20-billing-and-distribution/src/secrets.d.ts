/**
 * Secrets the Worker reads. `wrangler types` only sees secrets that are in a
 * local .env, so they are declared here too, and the types don't depend on
 * whether you have a .env yet. Set them with `npx wrangler secret put <NAME>`.
 */
declare namespace Cloudflare {
  interface Env {
    BETTER_AUTH_SECRET: string;
    /** HMAC key (32+ random bytes) that seals confirmations of destructive tools (step 16). */
    CONFIRMATION_KEY: string;
    /** stockroom_app on the shared database, through Neon's pooler (step 11: no Hyperdrive). */
    APP_DATABASE_URL: string;
    /** stockroom_app on the dedicated database stockroom_enterprise_1. */
    APP_DATABASE_URL_ENTERPRISE_1: string;
    /** Stripe TEST secret key (sk_test_...), step 20. The server refuses any other kind. */
    STRIPE_SECRET_KEY: string;
    /** Signing secret of the Stripe webhook endpoint (whsec_...), step 20. */
    STRIPE_WEBHOOK_SECRET: string;
  }
}

/**
 * The global Env the code uses (worker-configuration.d.ts) is built from the
 * bindings and .env, not from Cloudflare.Env, so the secrets above join it here.
 * Then the types are the same with or without a local .env, as in CI.
 */
interface Env extends Cloudflare.Env {}
