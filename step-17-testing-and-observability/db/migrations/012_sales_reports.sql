-- 012: year-end sales reports, built by a Cloudflare Workflow (step 13).
--
-- One row per report run. Its report_id IS the Workflow instance ID, and the
-- row is created (in the caller's company) BEFORE the instance, so the tools
-- always find a run through this table first: a run ID is only ever looked
-- up in the Workflow after the company's own table says it is theirs.
--
-- status: running -> awaiting_approval -> published
--         or refused (a right was lost before publishing), expired (no
--         approval in time), failed (a step ran out of retries).

CREATE TABLE sales_reports (
  org_id          text        NOT NULL CHECK (org_id <> ''),
  report_id       text        NOT NULL CHECK (report_id ~ '^rpt_[a-z0-9]{12,40}$'),
  started_by      text        NOT NULL,
  year            integer     NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  status          text        NOT NULL DEFAULT 'running'
                  CHECK (status IN ('running', 'awaiting_approval', 'published', 'refused', 'expired', 'failed')),
  current_step    text        NOT NULL DEFAULT 'queued',
  -- The finished summary (small: months, top products, top customers).
  summary         jsonb,
  reason          text        CHECK (length(reason) <= 300),
  approved_by     text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  published_at    timestamptz,
  PRIMARY KEY (org_id, report_id)
);

ALTER TABLE sales_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_reports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON sales_reports FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON sales_reports TO stockroom_app;
REVOKE TRUNCATE ON sales_reports FROM CURRENT_USER;
