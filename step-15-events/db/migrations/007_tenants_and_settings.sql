-- 007: where each company lives, and each company's settings.
--
-- Like every migration, this runs on EVERY tenant database (the shared one
-- and each dedicated one: yarn db:migrate:all), so they all keep one schema.

-- tenants: the tenant router's directory. A company with no row is on the
-- shared tier, so new companies need no setup. Only the row in the SHARED
-- database is ever read: it says whether a company has moved to a dedicated
-- database, and which Hyperdrive binding reaches it.
CREATE TABLE tenants (
  org_id            text        PRIMARY KEY CHECK (org_id <> ''),
  tier              text        NOT NULL CHECK (tier IN ('shared', 'enterprise')),
  database_binding  text        CHECK (database_binding ~ '^HYPERDRIVE_[A-Z0-9_]+$'),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  -- Shared companies use the shared binding; an enterprise company names its own.
  CHECK ((tier = 'shared' AND database_binding IS NULL)
      OR (tier = 'enterprise' AND database_binding IS NOT NULL))
);

-- company_settings: per-company preferences, read often and changed rarely
-- (cached in Workers KV under org:<orgId>:settings). No row = the defaults.
CREATE TABLE company_settings (
  org_id                   text          PRIMARY KEY CHECK (org_id <> ''),
  currency                 text          NOT NULL DEFAULT 'PKR'
                           CHECK (currency IN ('PKR', 'USD', 'EUR', 'GBP', 'AED', 'SAR')),
  fiscal_year_start_month  integer       NOT NULL DEFAULT 7
                           CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  sales_threshold          numeric(14,2) NOT NULL DEFAULT 100000 CHECK (sales_threshold >= 0),
  updated_at               timestamptz   NOT NULL DEFAULT now(),
  updated_by               text          NOT NULL
);

-- The same isolation as every other company table (migration 006).
DO $$
DECLARE
  company_table text;
BEGIN
  FOREACH company_table IN ARRAY ARRAY['public.tenants', 'public.company_settings']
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

-- The Worker reads its own company's tier, and reads and saves its own
-- company's settings. Moving a company between tiers is an operator's job
-- (yarn db:set-tier, as the owner), never the Worker's.
GRANT SELECT ON tenants TO stockroom_app;
GRANT SELECT, INSERT, UPDATE ON company_settings TO stockroom_app;
REVOKE TRUNCATE ON tenants, company_settings FROM CURRENT_USER;
