-- 011: background order imports (Cloudflare Queues).
--
-- bulk_import_orders records an import here and puts its rows on the queue;
-- the Worker's queue consumer writes the orders and one import_rows row per
-- CSV row. Queues deliver AT LEAST ONCE, so the consumer must be idempotent:
--   - import_rows is keyed by (org_id, import_id, row_no): a row is recorded
--     once, whatever happens;
--   - orders.import_id says which import created an order, so a redelivered
--     message recognises its own order and doesn't insert it again;
--   - the counts are COUNTED from import_rows, never incremented, so a retry
--     can't count a row twice.

CREATE TABLE imports (
  org_id          text        NOT NULL CHECK (org_id <> ''),
  import_id       text        NOT NULL CHECK (import_id ~ '^imp_[a-z0-9]{12,40}$'),
  started_by      text        NOT NULL,
  -- queued (rows on the queue) -> done; or refused (the starter lost the right
  -- to import while it ran), or failed (messages exhausted their retries).
  status          text        NOT NULL DEFAULT 'queued'
                  CHECK (status IN ('queued', 'done', 'refused', 'failed')),
  total_rows      integer     NOT NULL CHECK (total_rows > 0),
  refused_reason  text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  finished_at     timestamptz,
  PRIMARY KEY (org_id, import_id)
);

CREATE TABLE import_rows (
  org_id     text    NOT NULL,
  import_id  text    NOT NULL,
  row_no     integer NOT NULL CHECK (row_no > 0),
  status     text    NOT NULL CHECK (status IN ('imported', 'failed')),
  order_ref  text,
  reason     text    CHECK (length(reason) <= 300),
  PRIMARY KEY (org_id, import_id, row_no),
  FOREIGN KEY (org_id, import_id) REFERENCES imports (org_id, import_id) ON DELETE CASCADE
);

-- Which import created an order (NULL for orders made any other way).
ALTER TABLE orders ADD COLUMN import_id text;

DO $$
DECLARE
  company_table text;
BEGIN
  FOREACH company_table IN ARRAY ARRAY['public.imports', 'public.import_rows']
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

GRANT SELECT, INSERT, UPDATE ON imports TO stockroom_app;
GRANT SELECT, INSERT ON import_rows TO stockroom_app;
REVOKE TRUNCATE ON imports, import_rows FROM CURRENT_USER;
