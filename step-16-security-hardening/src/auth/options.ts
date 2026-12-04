import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { sso } from "@better-auth/sso";
import type { BetterAuthOptions } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { jwt, organization } from "better-auth/plugins";
import { OIDC_SCOPES, STOCKROOM_SCOPES } from "../security/scopes";

/** The two roles a person can hold in a company (a tenant). */
export const ROLES = ["member", "admin"] as const;
export type Role = (typeof ROLES)[number];

/** The access-token claim that carries the company chosen at connect time. */
export const ORG_CLAIM = "org_id";

/** Everything the auth config needs from outside, so tests and scripts can supply it. */
export type AuthDeps = {
  /** Better Auth's database: the D1 binding in the Worker. */
  database: BetterAuthOptions["database"];
  /** The public origin, e.g. https://learn-mcp-step-04.mujtabamcp.workers.dev */
  baseURL: string;
  secret: string;
  /** Lists the companies a user belongs to (oldest first), straight from the member table. */
  listCompanyIds: (userId: string) => Promise<string[]>;
  /** Has a company registered an SSO provider for this email domain? */
  ssoProviderExistsForDomain: (domain: string) => Promise<boolean>;
  /** Is this the secret from this invitation's link? (src/auth/invitation-token.ts) */
  invitationTokenMatches: (invitationId: unknown, token: unknown) => Promise<boolean>;
  /** Fetches MCP clients' Client ID Metadata Documents. */
  fetchClientMetadata: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  /** Require an SSO provider to prove it owns its email domain (DNS TXT) before use. */
  ssoDomainVerification: boolean;
  /** Limit sign-in and sign-up attempts per IP address. Off only in tests. */
  rateLimit: boolean;
};

/** Better Auth's endpoints that act on one invitation: each needs the link's secret token. */
const INVITATION_PATHS = new Set([
  "/organization/get-invitation",
  "/organization/accept-invitation",
  "/organization/reject-invitation",
]);

/** The MCP endpoint: tokens are issued for (audience-bound to) exactly this URL. */
export const mcpResourceFor = (baseURL: string): string => `${baseURL}/mcp`;

export function buildAuthOptions(deps: AuthDeps) {
  /** Does the session's active company still belong to this user? */
  const activeCompanyIsValid = async (session: { userId: string; activeOrganizationId?: unknown }) => {
    const active = session.activeOrganizationId;
    if (typeof active !== "string" || active === "") return false;
    return (await deps.listCompanyIds(session.userId)).includes(active);
  };

  return {
    appName: "Stockroom",
    baseURL: deps.baseURL,
    secret: deps.secret,
    database: deps.database,

    // Email and password sign-in. No email is sent in this step, so addresses
    // are not verified; SSO (below) is how a company vouches for its staff.
    emailAndPassword: { enabled: true, minPasswordLength: 10 },

    // Never attach an SSO sign-in to a password account whose email was never
    // proven, or someone who signed up first as ceo@acme.com would own the
    // real CEO's SSO login. This is Better Auth's default; we pin it here so
    // an upgrade can't quietly change it.
    account: { accountLinking: { requireLocalEmailVerified: true } },

    // Once a company has SSO for its email domain, its staff sign up through
    // SSO, not with a password. That stops a squatter from taking an address
    // first and blocking the real employee's SSO sign-in.
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        // Invitations work only through the link an admin hands over
        // (/accept-invite?id=…&token=…). Email addresses aren't verified yet,
        // so "signed in as the invited email" proves nothing: anyone can sign
        // up as any address. And an invitation's ID is not a secret: Better
        // Auth shows it to the company's members (get-full-organization and
        // others). So viewing, accepting or rejecting one also needs the
        // link's secret token, which no API ever returns.
        if (INVITATION_PATHS.has(ctx.path)) {
          const id = ctx.body?.invitationId ?? ctx.query?.id;
          const token = ctx.body?.token ?? ctx.query?.token;
          if (!(await deps.invitationTokenMatches(id, token))) {
            throw new APIError("FORBIDDEN", { message: "This invitation link isn't valid. Ask the admin for a new one." });
          }
        }
        // Belt and braces: our pages never list invitations, so nothing may.
        if (ctx.path === "/organization/list-user-invitations" || ctx.path === "/organization/list-invitations") {
          throw new APIError("FORBIDDEN", { message: "Invitations are only available through their link." });
        }
        if (ctx.path !== "/sign-up/email") return;
        const email: unknown = ctx.body?.email;
        const domain = typeof email === "string" ? email.split("@").pop()?.trim() : undefined;
        if (domain && (await deps.ssoProviderExistsForDomain(domain))) {
          throw new APIError("FORBIDDEN", {
            message: "Your company signs in with SSO. Use 'Sign in with your company (SSO)'.",
          });
        }
      }),
    },

    // The Worker makes its own pages, so the OAuth pages live on this origin.
    trustedOrigins: [deps.baseURL],

    // Login rate limits are kept per Worker instance; good enough until a
    // Durable Object holds them (step 11).
    rateLimit: { enabled: deps.rateLimit },

    databaseHooks: {
      user: {
        create: {
          // Every new person gets a personal company and is its admin, so
          // every user always belongs to at least one tenant.
          after: async (user, ctx) => {
            if (ctx === null || ctx === undefined) return;
            // SSO users join their company instead (organizationProvisioning).
            if (ctx.path.startsWith("/sso/")) return;
            const adapter = ctx.context.adapter;
            const company = await adapter.create<{ name: string; slug: string; createdAt: Date }, { id: string }>({
              model: "organization",
              data: {
                name: `${user.name || user.email}'s company`,
                slug: `personal-${user.id.toLowerCase()}`,
                createdAt: new Date(),
              },
            });
            await adapter.create({
              model: "member",
              data: { organizationId: company.id, userId: user.id, role: "admin", createdAt: new Date() },
            });
          },
        },
      },
      session: {
        create: {
          // Start each session in the user's first company, so most people
          // never see the "choose a company" page.
          before: async (session) => {
            const [first] = await deps.listCompanyIds(session.userId);
            return { data: { ...session, activeOrganizationId: first ?? null } };
          },
        },
      },
    },

    plugins: [
      // Signs access tokens (JWT) and publishes the public keys at /api/auth/jwks.
      jwt(),

      // Companies (tenants), members and roles. A company's creator is its admin.
      organization({ creatorRole: "admin" }),

      // Better Auth as the OAuth 2.1 authorization server for the MCP server.
      mcp({
        resource: mcpResourceFor(deps.baseURL),
        // What a connected app may be allowed to do (step 16). The 401 asks
        // for all three; a user's role still limits what they can do with them.
        scopes: [...OIDC_SCOPES, ...STOCKROOM_SCOPES],
        loginPage: "/sign-in",
        consentPage: "/consent",

        // Client ID Metadata Documents (below) are the 2026-07-28 default.
        // Dynamic Client Registration is deprecated but still allowed, so it
        // stays on as the fallback for clients that only know DCR.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationDefaultApplicationType: "infer",

        // After sign-in, make sure the user has picked a company they belong to.
        postLogin: {
          page: "/select-company",
          shouldRedirect: async ({ session, isContinuation }) => {
            if (!(await activeCompanyIsValid(session))) return true;
            // Ask people in several companies which one to connect, once.
            const companies = await deps.listCompanyIds(session.userId);
            return !isContinuation && companies.length > 1;
          },
          // Consent is remembered per company, and the token is issued for it.
          consentReferenceId: async ({ session }) => {
            if (session === undefined || !(await activeCompanyIsValid(session))) {
              throw new APIError("BAD_REQUEST", {
                error: "set_organization",
                error_description: "Choose a company before connecting.",
              });
            }
            return session.activeOrganizationId as string;
          },
        },
        // The company the user chose travels in the token. The role does not:
        // it is looked up on every request, so a demotion applies at once.
        customAccessTokenClaims: ({ referenceId }) => ({ [ORG_CLAIM]: referenceId ?? null }),
      }),

      cimd({
        fetchClientMetadataResource: deps.fetchClientMetadata,
        metadataProfile: "mcp-2026-07-28",
      }),

      // Company single sign-on (OIDC or SAML). A company admin registers the
      // company's identity provider; staff who sign in through it join that
      // company as members.
      sso({
        organizationProvisioning: { defaultRole: "member" },
        domainVerification: { enabled: deps.ssoDomainVerification },
      }),
    ],
  } satisfies BetterAuthOptions;
}
