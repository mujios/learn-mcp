import { isPublicRoutableHost } from "@better-auth/core/utils/host";

/** Long enough for a slow host, short enough not to hold a sign-in open. */
const FETCH_TIMEOUT_MS = 5_000;

/**
 * Fetches a Client ID Metadata Document: the JSON file an MCP client (Claude,
 * ChatGPT) publishes at its client_id URL to describe itself.
 *
 * The cimd plugin ships a Node transport that resolves DNS once and pins the
 * connection, to stop a malicious client_id pointing the server at a private
 * address (SSRF). A Worker can't do that (no DNS or sockets API), but it also
 * doesn't need to: a Worker's fetch leaves from Cloudflare's edge to the
 * public internet and has no private network to reach. So we keep the checks
 * that still matter here: HTTPS only, no special-use IP literals or cloud
 * metadata hosts, never follow redirects, and a timeout.
 */
export async function fetchClientMetadataOnWorkers(
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input.toString());
  if (url.protocol !== "https:") {
    throw new TypeError(`Client metadata must be fetched over HTTPS, not ${url.protocol}`);
  }
  if (!isPublicRoutableHost(url.hostname)) {
    throw new TypeError(`Refusing to fetch client metadata from ${url.hostname}`);
  }
  return fetch(url, {
    ...init,
    method: init?.method ?? "GET",
    // A redirect could point at a host we never checked, so return it as is.
    redirect: "manual",
    signal: init?.signal ?? AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
}
