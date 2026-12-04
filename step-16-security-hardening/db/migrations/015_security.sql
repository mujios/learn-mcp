-- 015: security hardening (step 16).
--
-- orders.note: free text a person types with an order ("deliver after 5pm").
--   It is the prompt-injection test bed: whatever it says is DATA, shown to
--   the model marked as untrusted, never followed. Short on purpose.
--
-- delete_order: an admin can delete an order entered by mistake, after the
--   user types its reference to confirm (elicitation). Its lines go with it.
--
-- audit_log: who called which tool, when, and how it ended. No arguments, no
--   results and no personal data: the tool name, the outcome and the request
--   ID are enough to reconstruct what happened from the other tables.
--   Appended only: the app role can neither change nor delete a row.

ALTER TABLE orders ADD COLUMN note text CHECK (note IS NULL OR length(note) <= 500);

GRANT DELETE ON orders, order_items TO stockroom_app;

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

ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON audit_log FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT ON audit_log TO stockroom_app;
REVOKE TRUNCATE ON audit_log FROM CURRENT_USER;
