import { betterAuth } from "better-auth";
import { env } from "cloudflare:workers";
import { fetchClientMetadataOnWorkers } from "./cimd-fetch";
import { invitationTokenMatches } from "./invitation-token";
import { listCompanyIds, ssoProviderExistsForDomain } from "./membership";
import { buildAuthOptions } from "./options";

function createAuth() {
  // wrangler types sees only today's value ("on"); the variable can change.
  const ssoDomainVerification = String(env.SSO_DOMAIN_VERIFICATION) !== "off";
  return betterAuth(
    buildAuthOptions({
      database: env.AUTH_DB,
      baseURL: env.BETTER_AUTH_URL,
      secret: env.BETTER_AUTH_SECRET,
      listCompanyIds: (userId) => listCompanyIds(env.AUTH_DB, userId),
      invitationTokenMatches: (id, token) => invitationTokenMatches(env.AUTH_DB, id, token),
      ssoProviderExistsForDomain: (domain) =>
        ssoProviderExistsForDomain(env.AUTH_DB, domain, { verifiedOnly: ssoDomainVerification }),
      fetchClientMetadata: fetchClientMetadataOnWorkers,
      ssoDomainVerification,
      rateLimit: String(env.AUTH_RATE_LIMIT) !== "off",
    }),
  );
}

export type Auth = ReturnType<typeof createAuth>;

let instance: Auth | undefined;

/**
 * The one Better Auth instance for this Worker: the OAuth authorization server
 * (sign-in, consent, tokens, discovery) and the source of users and companies.
 *
 * It is built on the first request, not at start-up, because building it
 * reads D1 and Workers forbids I/O outside a request. It is then reused: it
 * holds configuration, never request data.
 */
export function getAuth(): Auth {
  instance ??= createAuth();
  return instance;
}
