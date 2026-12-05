-- 016: plans and billing (step 20).
--
-- plans            the price list: three plans and their monthly limits. Not
--                  company data: every company reads the same rows.
-- company_plans    each company's plan and its Stripe subscription. No row
--                  means the Free plan. Changed ONLY by Stripe's webhook.
-- checkout_sessions every Checkout session the server created, recorded
--                  against the company that asked. The webhook finds the
--                  company from this record, never from Stripe metadata or
--                  anything the client sent.
-- stripe_events    every Stripe event processed, by ID: an event delivered
--                  twice is applied once.
--
-- Billing lives in the SHARED database even for enterprise companies (like
-- the tenants directory): a webhook must find the company before it knows
-- where its data lives.
--
-- The webhook has no signed-in company, and row-level security hides every
-- row from stockroom_app without one. Two narrow SECURITY DEFINER functions
-- answer the only question it needs ("whose session/subscription is this?")
-- and nothing more; the update itself then runs under RLS as that company.

CREATE TABLE plans (
  plan_id             text    PRIMARY KEY CHECK (plan_id IN ('free', 'pro', 'business')),
  name                text    NOT NULL,
  rank                integer NOT NULL UNIQUE,
  price_usd_cents     integer NOT NULL CHECK (price_usd_cents >= 0),
  monthly_tool_calls  integer NOT NULL CHECK (monthly_tool_calls > 0),
  monthly_heavy_jobs  integer NOT NULL CHECK (monthly_heavy_jobs >= 0),
  max_members         integer NOT NULL CHECK (max_members > 0),
  -- Set per Stripe account by `yarn stripe:setup` (test mode). NULL for Free.
  stripe_price_id     text    UNIQUE CHECK (stripe_price_id IS NULL OR stripe_price_id ~ '^price_[A-Za-z0-9]{8,64}$')
);

INSERT INTO plans (plan_id, name, rank, price_usd_cents, monthly_tool_calls, monthly_heavy_jobs, max_members) VALUES
  ('free',     'Free',     0,    0,    300,   2,  3),
  ('pro',      'Pro',      1, 2900,   5000,  20, 10),
  ('business', 'Business', 2, 9900,  25000, 100, 50);

GRANT SELECT ON plans TO stockroom_app;

CREATE TABLE company_plans (
  org_id                  text        PRIMARY KEY CHECK (org_id <> ''),
  plan_id                 text        NOT NULL REFERENCES plans (plan_id),
  status                  text        NOT NULL CHECK (status IN ('active', 'past_due', 'canceled')),
  stripe_customer_id      text        CHECK (stripe_customer_id IS NULL OR stripe_customer_id ~ '^cus_[A-Za-z0-9]{6,64}$'),
  stripe_subscription_id  text        UNIQUE CHECK (stripe_subscription_id IS NULL OR stripe_subscription_id ~ '^sub_[A-Za-z0-9]{6,64}$'),
  current_period_end      timestamptz,
  -- Stripe's `created` (seconds) of the event that set this row: an older event never undoes a newer one.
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

-- Background work remembers the plan it was started on, so a cancellation
-- can stop it at its next run-time check (imports, step 12; reports, step 13).
ALTER TABLE imports ADD COLUMN plan_at_start text NOT NULL DEFAULT 'free' REFERENCES plans (plan_id);
ALTER TABLE sales_reports ADD COLUMN plan_at_start text NOT NULL DEFAULT 'free' REFERENCES plans (plan_id);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['company_plans', 'checkout_sessions', 'stripe_events'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I FOR ALL TO stockroom_app '
      'USING (org_id = current_setting(''app.tenant_id'', true)) '
      'WITH CHECK (org_id = current_setting(''app.tenant_id'', true))', t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE ON company_plans, checkout_sessions TO stockroom_app;
GRANT SELECT, INSERT ON stripe_events TO stockroom_app;
REVOKE TRUNCATE ON company_plans, checkout_sessions, stripe_events FROM CURRENT_USER;

-- The webhook's only way to find a company: by an ID the SERVER recorded.
-- They return an org_id and nothing else, and are callable only by stockroom_app.
CREATE FUNCTION billing_company_for_session(p_session_id text) RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
  AS $$ SELECT org_id FROM checkout_sessions WHERE session_id = p_session_id $$;

CREATE FUNCTION billing_company_for_subscription(p_subscription_id text) RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
  AS $$ SELECT org_id FROM company_plans WHERE stripe_subscription_id = p_subscription_id $$;

REVOKE ALL ON FUNCTION billing_company_for_session(text), billing_company_for_subscription(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing_company_for_session(text), billing_company_for_subscription(text) TO stockroom_app;
