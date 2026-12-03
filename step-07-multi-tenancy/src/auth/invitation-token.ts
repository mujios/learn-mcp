/**
 * Invitation link secrets. The link carries a random token; D1 keeps only its
 * SHA-256 hash, so a leaked database row can't be turned back into a link.
 * Comparing hashes (not the tokens themselves) also means the comparison's
 * timing reveals nothing useful about the token.
 */

const TOKEN_BYTES = 32;

function toBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Makes a new secret for an invitation (replacing any older one) and returns it for the link. */
export async function issueInvitationToken(db: D1Database, invitationId: string): Promise<string> {
  const token = toBase64Url(crypto.getRandomValues(new Uint8Array(TOKEN_BYTES)));
  await db
    .prepare(
      'INSERT INTO "invitation_token" ("invitationId", "tokenHash", "createdAt") VALUES (?, ?, ?) ' +
        'ON CONFLICT ("invitationId") DO UPDATE SET "tokenHash" = excluded."tokenHash", "createdAt" = excluded."createdAt"',
    )
    .bind(invitationId, await sha256Hex(token), new Date().toISOString())
    .run();
  return token;
}

/** Does this token belong to this invitation? An invitation with no token (made any other way) never matches. */
export async function invitationTokenMatches(db: D1Database, invitationId: unknown, token: unknown): Promise<boolean> {
  if (typeof invitationId !== "string" || typeof token !== "string" || token.length > 200) return false;
  const row = await db
    .prepare('SELECT "tokenHash" FROM "invitation_token" WHERE "invitationId" = ?')
    .bind(invitationId)
    .first<{ tokenHash: string }>();
  return row !== null && row.tokenHash === (await sha256Hex(token));
}
