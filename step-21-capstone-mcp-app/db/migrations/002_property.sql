-- 002: the property product's data, in third normal form.
--
--   properties ─< units ─< leases >─ renters
--                            └─< rent_invoices ─< payments
--   units ─< maintenance_tickets
--
-- Nothing derived is stored, so nothing can disagree:
--   - a unit is occupied when it has an ACTIVE lease (not an "occupied" column);
--   - an invoice's paid amount and balance come from its payments (no "paid" column);
--   - arrears are open invoices past their due date.
-- Rules the database enforces, whatever the code does:
--   - at most one active lease per unit;
--   - at most one invoice per lease per month;
--   - a bank reference is recorded once per company (re-importing a statement can't pay twice).
--
-- Free text a person typed (renter notes, ticket descriptions, lease notes,
-- bank descriptions) is DATA: shown quoted as untrusted, never followed (step 16).

CREATE TABLE properties (
  org_id       text        NOT NULL CHECK (org_id <> ''),
  property_id  bigint      GENERATED ALWAYS AS IDENTITY,
  name         text        NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  address      text        NOT NULL CHECK (length(address) BETWEEN 1 AND 300),
  city         text        NOT NULL CHECK (length(city) BETWEEN 1 AND 80),
  kind         text        NOT NULL CHECK (kind IN ('residential', 'commercial', 'mixed')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, property_id),
  UNIQUE (org_id, name)
);

CREATE TABLE units (
  org_id       text          NOT NULL,
  unit_id      bigint        GENERATED ALWAYS AS IDENTITY,
  property_id  bigint        NOT NULL,
  label        text          NOT NULL CHECK (length(label) BETWEEN 1 AND 40),
  bedrooms     smallint      CHECK (bedrooms BETWEEN 0 AND 20),
  area_sqft    integer       CHECK (area_sqft BETWEEN 1 AND 1000000),
  asking_rent  numeric(12,2) NOT NULL CHECK (asking_rent >= 0),
  PRIMARY KEY (org_id, unit_id),
  UNIQUE (org_id, property_id, label),
  FOREIGN KEY (org_id, property_id) REFERENCES properties (org_id, property_id)
);

-- "Renters", not "tenants": in this codebase a tenant is a customer COMPANY
-- (multi-tenancy, step 7). Tools and screens still say "tenant", the landlord's word.
CREATE TABLE renters (
  org_id      text        NOT NULL CHECK (org_id <> ''),
  renter_id   bigint      GENERATED ALWAYS AS IDENTITY,
  full_name   text        NOT NULL CHECK (length(full_name) BETWEEN 1 AND 120),
  email       text        CHECK (email IS NULL OR (email = lower(email) AND email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$')),
  phone       text        CHECK (phone IS NULL OR phone ~ '^\+?[0-9 ()-]{7,20}$'),
  notes       text        CHECK (notes IS NULL OR length(notes) <= 500),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, renter_id),
  UNIQUE (org_id, email)
);

CREATE TABLE leases (
  org_id         text          NOT NULL,
  lease_id       bigint        GENERATED ALWAYS AS IDENTITY,
  unit_id        bigint        NOT NULL,
  renter_id      bigint        NOT NULL,
  start_date     date          NOT NULL,
  end_date       date,
  monthly_rent   numeric(12,2) NOT NULL CHECK (monthly_rent > 0),
  deposit        numeric(12,2) NOT NULL DEFAULT 0 CHECK (deposit >= 0),
  -- Day of the month rent is due (1 to 28, so every month has it).
  due_day        smallint      NOT NULL DEFAULT 5 CHECK (due_day BETWEEN 1 AND 28),
  status         text          NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'ended')),
  ended_on       date,
  ended_reason   text          CHECK (ended_reason IS NULL OR length(ended_reason) <= 300),
  notes          text          CHECK (notes IS NULL OR length(notes) <= 500),
  created_by     text          NOT NULL,
  created_at     timestamptz   NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, lease_id),
  FOREIGN KEY (org_id, unit_id) REFERENCES units (org_id, unit_id),
  FOREIGN KEY (org_id, renter_id) REFERENCES renters (org_id, renter_id),
  CHECK (end_date IS NULL OR end_date >= start_date),
  CHECK ((status = 'active' AND ended_on IS NULL) OR (status = 'ended' AND ended_on IS NOT NULL))
);
-- One active lease per unit: occupancy can't be double-booked, whatever the code does.
CREATE UNIQUE INDEX leases_one_active_per_unit ON leases (org_id, unit_id) WHERE status = 'active';

CREATE TABLE rent_invoices (
  org_id      text          NOT NULL,
  invoice_id  bigint        GENERATED ALWAYS AS IDENTITY,
  lease_id    bigint        NOT NULL,
  -- The month the rent is for (always the 1st).
  period      date          NOT NULL CHECK (extract(day FROM period) = 1),
  amount      numeric(12,2) NOT NULL CHECK (amount > 0),
  due_date    date          NOT NULL,
  -- issued or void; "paid" is not stored: it comes from payments.
  status      text          NOT NULL DEFAULT 'issued' CHECK (status IN ('issued', 'void')),
  void_reason text          CHECK (void_reason IS NULL OR length(void_reason) <= 300),
  issued_at   timestamptz   NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, invoice_id),
  UNIQUE (org_id, lease_id, period),
  FOREIGN KEY (org_id, lease_id) REFERENCES leases (org_id, lease_id),
  CHECK ((status = 'void') = (void_reason IS NOT NULL))
);

CREATE TABLE imports (
  org_id          text        NOT NULL CHECK (org_id <> ''),
  import_id       text        NOT NULL CHECK (import_id ~ '^imp_[a-z0-9]{12,40}$'),
  started_by      text        NOT NULL,
  status          text        NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'done', 'refused', 'failed')),
  total_rows      integer     NOT NULL CHECK (total_rows > 0),
  refused_reason  text,
  plan_at_start   text        NOT NULL DEFAULT 'free' REFERENCES plans (plan_id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  finished_at     timestamptz,
  PRIMARY KEY (org_id, import_id)
);
CREATE TABLE import_rows (
  org_id      text    NOT NULL,
  import_id   text    NOT NULL,
  row_no      integer NOT NULL CHECK (row_no > 0),
  status      text    NOT NULL CHECK (status IN ('matched', 'unmatched', 'duplicate', 'failed')),
  reference   text    CHECK (reference IS NULL OR length(reference) <= 80),
  invoice_id  bigint,
  reason      text    CHECK (reason IS NULL OR length(reason) <= 300),
  PRIMARY KEY (org_id, import_id, row_no),
  FOREIGN KEY (org_id, import_id) REFERENCES imports (org_id, import_id) ON DELETE CASCADE
);

CREATE TABLE payments (
  org_id       text          NOT NULL,
  payment_id   bigint        GENERATED ALWAYS AS IDENTITY,
  invoice_id   bigint        NOT NULL,
  amount       numeric(12,2) NOT NULL CHECK (amount > 0),
  paid_on      date          NOT NULL,
  method       text          NOT NULL CHECK (method IN ('bank', 'cash', 'cheque', 'online')),
  -- The bank's reference: recorded once per company, so a statement imported twice can't pay twice.
  reference    text          CHECK (reference IS NULL OR length(reference) BETWEEN 1 AND 80),
  import_id    text,
  recorded_by  text          NOT NULL,
  recorded_at  timestamptz   NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, payment_id),
  UNIQUE (org_id, reference),
  FOREIGN KEY (org_id, invoice_id) REFERENCES rent_invoices (org_id, invoice_id),
  FOREIGN KEY (org_id, import_id) REFERENCES imports (org_id, import_id)
);

CREATE TABLE maintenance_tickets (
  org_id           text        NOT NULL,
  ticket_id        bigint      GENERATED ALWAYS AS IDENTITY,
  unit_id          bigint      NOT NULL,
  title            text        NOT NULL CHECK (length(title) BETWEEN 3 AND 120),
  description      text        NOT NULL CHECK (length(description) BETWEEN 1 AND 1000),
  priority         text        NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'urgent')),
  status           text        NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'resolved', 'closed')),
  opened_by        text        NOT NULL,
  opened_at        timestamptz NOT NULL DEFAULT now(),
  resolved_at      timestamptz,
  resolution_note  text        CHECK (resolution_note IS NULL OR length(resolution_note) <= 500),
  PRIMARY KEY (org_id, ticket_id),
  FOREIGN KEY (org_id, unit_id) REFERENCES units (org_id, unit_id)
);
CREATE INDEX tickets_org_status_idx ON maintenance_tickets (org_id, status, opened_at DESC);

-- The rent reminder runs (a Workflow per invoice): what the model and the staff can check.
CREATE TABLE rent_reminders (
  org_id          text        NOT NULL,
  invoice_id      bigint      NOT NULL,
  run_id          text        NOT NULL CHECK (run_id ~ '^rem_[a-z0-9]{12,40}$'),
  started_by      text        NOT NULL,
  status          text        NOT NULL DEFAULT 'waiting'
                  CHECK (status IN ('waiting', 'reminding', 'paid', 'stopped', 'finished', 'failed')),
  reminders_sent  integer     NOT NULL DEFAULT 0 CHECK (reminders_sent >= 0),
  last_step       text        NOT NULL DEFAULT 'started',
  reason          text        CHECK (reason IS NULL OR length(reason) <= 300),
  plan_at_start   text        NOT NULL DEFAULT 'free' REFERENCES plans (plan_id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, run_id),
  UNIQUE (org_id, invoice_id),
  FOREIGN KEY (org_id, invoice_id) REFERENCES rent_invoices (org_id, invoice_id)
);

SELECT protect_company_table(t) FROM unnest(ARRAY[
  'properties', 'units', 'renters', 'leases', 'rent_invoices', 'payments',
  'maintenance_tickets', 'imports', 'import_rows', 'rent_reminders'
]::regclass[]) AS t;

GRANT SELECT, INSERT ON properties, units, renters TO stockroom_app;
GRANT UPDATE (full_name, email, phone, notes) ON renters TO stockroom_app;
GRANT UPDATE (asking_rent) ON units TO stockroom_app;
GRANT SELECT, INSERT ON leases TO stockroom_app;
GRANT UPDATE (status, ended_on, ended_reason, end_date) ON leases TO stockroom_app;
GRANT SELECT, INSERT ON rent_invoices TO stockroom_app;
GRANT UPDATE (status, void_reason) ON rent_invoices TO stockroom_app;
-- Payments are appended, never edited or deleted: a mistake is corrected by voiding the invoice.
GRANT SELECT, INSERT ON payments TO stockroom_app;
GRANT SELECT, INSERT ON maintenance_tickets TO stockroom_app;
GRANT UPDATE (status, priority, resolved_at, resolution_note) ON maintenance_tickets TO stockroom_app;
GRANT SELECT, INSERT, UPDATE ON imports, rent_reminders TO stockroom_app;
GRANT SELECT, INSERT ON import_rows TO stockroom_app;
