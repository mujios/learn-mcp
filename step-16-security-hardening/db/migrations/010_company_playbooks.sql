-- 010: each company's playbook, the data behind its company-playbook skill.
--
-- A company admin sets it with update_company_playbook. The server renders it
-- into a skill for that company only, as QUOTED DATA under a heading, never as
-- instructions. So everything here is plain, short, single-line text, checked
-- both by the tool's input schema and by the constraints below.
--
-- version goes up on every change. It is in the skill's frontmatter, and the
-- skill's content (so its digest) changes with it, so a client that approved
-- the old playbook asks the user to approve the new one.

CREATE TABLE company_playbooks (
  org_id                text          PRIMARY KEY CHECK (org_id <> ''),
  monthly_sales_target  numeric(14,2) CHECK (monthly_sales_target >= 0),
  -- [{"term": "atta", "meaning": "Chakki Atta 10kg"}, ...]: the company's own names.
  product_terms         jsonb         NOT NULL DEFAULT '[]'::jsonb
                        CHECK (jsonb_typeof(product_terms) = 'array' AND jsonb_array_length(product_terms) <= 20),
  -- ["Check returns against the returns policy", ...], in order.
  signoff_steps         jsonb         NOT NULL DEFAULT '[]'::jsonb
                        CHECK (jsonb_typeof(signoff_steps) = 'array' AND jsonb_array_length(signoff_steps) <= 10),
  version               integer       NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_at            timestamptz   NOT NULL DEFAULT now(),
  updated_by            text          NOT NULL
);

-- The same isolation as every other company table.
ALTER TABLE company_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_playbooks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_playbooks FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON company_playbooks TO stockroom_app;
REVOKE TRUNCATE ON company_playbooks FROM CURRENT_USER;
