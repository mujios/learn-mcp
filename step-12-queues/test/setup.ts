import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";

declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
    }
  }
}

// Create Better Auth's tables in the test D1 (a no-op once applied).
await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS);
