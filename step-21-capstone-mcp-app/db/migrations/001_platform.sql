-- 001: the platform every Stockroom product shares (carried over from the
-- sales server, steps 5 to 20): the least-privilege app role, the tenant
-- directory, per-company settings, the audit log, events, background
-- imports and billing. The property product's own tables are in 002.
--
-- Every company table: org_id in the key, row-level security ENABLED and
-- FORCED, one tenant_isolation policy (USING and WITH CHECK on the company
-- set per transaction), and only the grants stockroom_app needs.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT;
  END IF;
END
$$;
GRANT USAGE ON SCHEMA public TO stockroom_app;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- One policy, for every company table: the row's company must be the one set
-- for this transaction (set_config('app.tenant_id', ..., true) in forTenant).
CREATE FUNCTION protect_company_table(t regclass) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
  EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
  EXECUTE format(
    'CREATE POLICY tenant_isolation ON %s FOR ALL TO stockroom_app '
    'USING (org_id = current_setting(''app.tenant_id'', true)) '
    'WITH CHECK (org_id = current_setting(''app.tenant_id'', true))', t);
  EXECUTE format('REVOKE TRUNCATE ON %s FROM CURRENT_USER', t);
END $$;
REVOKE ALL ON FUNCTION protect_company_table(regclass) FROM PUBLIC;

-- The tenant directory: which database a company's data lives in (step 7).
CREATE TABLE tenants (
  org_id            text        PRIMARY KEY CHECK (org_id <> ''),
  tier              text        NOT NULL CHECK (tier IN ('shared', 'enterprise')),
  database_binding  text        CHECK (database_binding ~ '^HYPERDRIVE_[A-Z0-9_]+$'),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CHECK ((tier = 'shared' AND database_binding IS NULL) OR (tier = 'enterprise' AND database_binding IS NOT NULL))
);
SELECT protect_company_table('tenants');
GRANT SELECT ON tenants TO stockroom_app;

-- Per-company settings for the property product.
CREATE TABLE company_settings (
  org_id               text        PRIMARY KEY CHECK (org_id <> ''),
  currency             text        NOT NULL DEFAULT 'PKR' CHECK (currency IN ('PKR', 'USD', 'EUR', 'GBP', 'AED', 'SAR')),
  -- Days after an invoice's due date before it counts as overdue and reminders start.
  grace_days           integer     NOT NULL DEFAULT 3 CHECK (grace_days BETWEEN 0 AND 30),
  -- Days between rent reminders, and how many to send at most.
  reminder_every_days  integer     NOT NULL DEFAULT 7 CHECK (reminder_every_days BETWEEN 1 AND 30),
  max_reminders        integer     NOT NULL DEFAULT 3 CHECK (max_reminders BETWEEN 0 AND 10),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  updated_by           text        NOT NULL
);
SELECT protect_company_table('company_settings');
GRANT SELECT, INSERT, UPDATE ON company_settings TO stockroom_app;

-- Who called which tool, when, and how it ended. Never arguments or results (step 16).
CREATE TABLE audit_log (
  org_id       text        NOT NULL CHECK (org_id <> ''),
  audit_id     bigint      GENERATED ALWAYS AS IDENTITY,
  at           timestamptz NOT NULL DEFAULT now(),
  user_id      text        NOT NULL CHECK (length(user_id) BETWEEN 1 AND 64),
  tool         text        NOT NULL CHECK (tool ~ '^[a-z_]{1,64}$'),
  outcome      text        NOT NULL CHECK (outcome IN ('ok', 'error', 'refused', 'confirmation_requested')),
  request_id   text        NOT NULL CHECK (length(request_id) BETWEEN 1 AND 64),
  duration_ms  integer     NOT NULL CHECK (duration_ms >= 0),
  PRIMARY KEY (org_id, audit_id)
);
CREATE INDEX audit_log_org_at_idx ON audit_log (org_id, at DESC);
SELECT protect_company_table('audit_log');
GRANT SELECT, INSERT ON audit_log TO stockroom_app;

-- MCP Events (step 15): rent.overdue and ticket.opened, per company.
CREATE TABLE events (
  org_id       text        NOT NULL CHECK (org_id <> ''),
  seq          bigint      NOT NULL CHECK (seq > 0),
  event_id     text        NOT NULL CHECK (length(event_id) BETWEEN 1 AND 200),
  name         text        NOT NULL CHECK (name IN ('rent.overdue', 'ticket.opened')),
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
SELECT protect_company_table('events');
SELECT protect_company_table('event_subscribers');
GRANT SELECT, INSERT ON events TO stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON event_subscribers TO stockroom_app;

-- Plans and billing (step 20). The price list is shared; the rest is per company.
CREATE TABLE plans (
  plan_id             text    PRIMARY KEY CHECK (plan_id IN ('free', 'pro', 'business')),
  name                text    NOT NULL,
  rank                integer NOT NULL UNIQUE,
  price_usd_cents     integer NOT NULL CHECK (price_usd_cents >= 0),
  monthly_tool_calls  integer NOT NULL CHECK (monthly_tool_calls > 0),
  monthly_heavy_jobs  integer NOT NULL CHECK (monthly_heavy_jobs >= 0),
  max_members         integer NOT NULL CHECK (max_members > 0),
  -- Units under management: the property product's main limit.
  max_units           integer NOT NULL CHECK (max_units > 0),
  stripe_price_id     text    UNIQUE CHECK (stripe_price_id IS NULL OR stripe_price_id ~ '^price_[A-Za-z0-9]{8,64}$')
);
INSERT INTO plans (plan_id, name, rank, price_usd_cents, monthly_tool_calls, monthly_heavy_jobs, max_members, max_units) VALUES
  ('free',     'Starter', 0,    0,   500,  4,  2,  10),
  ('pro',      'Growth',  1, 3900,  8000, 40, 10, 150),
  ('business', 'Agency',  2, 14900, 40000, 200, 50, 1000);
GRANT SELECT ON plans TO stockroom_app;

CREATE TABLE company_plans (
  org_id                  text        PRIMARY KEY CHECK (org_id <> ''),
  plan_id                 text        NOT NULL REFERENCES plans (plan_id),
  status                  text        NOT NULL CHECK (status IN ('active', 'past_due', 'canceled')),
  stripe_customer_id      text        CHECK (stripe_customer_id IS NULL OR stripe_customer_id ~ '^cus_[A-Za-z0-9]{6,64}$'),
  stripe_subscription_id  text        UNIQUE CHECK (stripe_subscription_id IS NULL OR stripe_subscription_id ~ '^sub_[A-Za-z0-9]{6,64}$'),
  current_period_end      timestamptz,
  last_event_created      bigint      NOT NULL,
  updated_at              timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE checkout_sessions (
  org_id        text        NOT NULL CHECK (org_id <> ''),
  session_id    text        PRIMARY KEY CHECK (session_id ~ '^cs_(test|live)_[A-Za-z0-9]{10,200}$'),
  plan_id       text        NOT NULL REFERENCES plans (plan_id),
  created_by    text        NOT NULL,
  url           text        NOT NULL CHECK (url LIKE 'https://checkout.stripe.com/%'),
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  completed_at  timestamptz
);
CREATE INDEX checkout_sessions_org_idx ON checkout_sessions (org_id, created_at DESC);
CREATE TABLE stripe_events (
  event_id      text        PRIMARY KEY CHECK (event_id ~ '^evt_[A-Za-z0-9]{6,200}$'),
  org_id        text        NOT NULL CHECK (org_id <> ''),
  type          text        NOT NULL CHECK (length(type) <= 100),
  created       bigint      NOT NULL,
  processed_at  timestamptz NOT NULL DEFAULT now()
);
SELECT protect_company_table('company_plans');
SELECT protect_company_table('checkout_sessions');
SELECT protect_company_table('stripe_events');
GRANT SELECT, INSERT, UPDATE ON company_plans, checkout_sessions TO stockroom_app;
GRANT SELECT, INSERT ON stripe_events TO stockroom_app;

-- The webhook's only way to find a company: by an ID the server recorded (step 20).
CREATE FUNCTION billing_company_for_session(p_session_id text) RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
  AS $$ SELECT org_id FROM checkout_sessions WHERE session_id = p_session_id $$;
CREATE FUNCTION billing_company_for_subscription(p_subscription_id text) RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
  AS $$ SELECT org_id FROM company_plans WHERE stripe_subscription_id = p_subscription_id $$;
REVOKE ALL ON FUNCTION billing_company_for_session(text), billing_company_for_subscription(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing_company_for_session(text), billing_company_for_subscription(text) TO stockroom_app;
