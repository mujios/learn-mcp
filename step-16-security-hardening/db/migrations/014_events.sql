-- 014: MCP Events (step 15).
--
-- events: the company's event log, the durable upstream behind poll cursors.
--   seq is numbered PER COMPANY (1, 2, 3… within each org), so a cursor never
--   reveals how many events other companies have. event_id is the stable,
--   upstream-derived ID ("order.created:SO-…"): a second insert of the same
--   event does nothing, so a duplicate queue delivery can't create a copy.
--
-- event_subscribers: which users in a company hold webhook subscriptions, so
--   an event's fan-out knows whose UserState Durable Object to ask. The
--   subscriptions themselves (URL, secret, TTL) live in that object.

CREATE TABLE events (
  org_id       text        NOT NULL CHECK (org_id <> ''),
  seq          bigint      NOT NULL CHECK (seq > 0),
  event_id     text        NOT NULL CHECK (length(event_id) BETWEEN 1 AND 200),
  name         text        NOT NULL CHECK (name IN ('order.created', 'sales.threshold_reached')),
  data         jsonb       NOT NULL,
  occurred_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, seq),
  UNIQUE (org_id, event_id)
);
CREATE INDEX events_org_name_seq_idx ON events (org_id, name, seq);

CREATE TABLE event_subscribers (
  org_id      text        NOT NULL CHECK (org_id <> ''),
  user_id     text        NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, user_id)
);

DO $$
DECLARE
  company_table text;
BEGIN
  FOREACH company_table IN ARRAY ARRAY['public.events', 'public.event_subscribers']
  LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', company_table);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', company_table);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s FOR ALL TO stockroom_app '
      'USING (org_id = current_setting(''app.tenant_id'', true)) '
      'WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      company_table
    );
  END LOOP;
END
$$;

-- Events are appended (never changed); subscriber rows come and go.
GRANT SELECT, INSERT ON events TO stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON event_subscribers TO stockroom_app;
REVOKE TRUNCATE ON events, event_subscribers FROM CURRENT_USER;
