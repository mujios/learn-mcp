-- The secret that makes an invitation link work.
--
-- Email addresses aren't verified yet, so "signed in as the invited address"
-- proves nothing, and an invitation's ID is visible to other members (Better
-- Auth's organization endpoints return it). So accepting needs a second,
-- secret token that exists only in the link the admin hands over. Only its
-- SHA-256 hash is stored here; no API ever returns it.
create table "invitation_token" (
  "invitationId" text not null primary key references "invitation" ("id") on delete cascade,
  "tokenHash" text not null,
  "createdAt" date not null
);
