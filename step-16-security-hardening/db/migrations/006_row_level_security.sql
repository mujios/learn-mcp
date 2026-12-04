-- 006: row-level security (RLS) on every table that holds company data.
--
-- The tools already filter on org_id. RLS is the second guard behind them:
-- Postgres itself hides other companies' rows from stockroom_app, so a query
-- that forgets its WHERE, or a bug we haven't found yet, still can't leak.
--
--   ENABLE  turns the policies on.
--   FORCE   applies them to the table's owner too, so no role we connect as
--           skips them by accident (only a BYPASSRLS role, which the Worker
--           never uses, is exempt).
--   USING       which existing rows a statement can see, update or delete.
--   WITH CHECK  which rows a statement may write: inserting a row for another
--               company is refused, not silently hidden.
--
-- The company comes from app.tenant_id, which forTenant() sets per
-- transaction from the verified token. current_setting(..., true) returns
-- NULL when it isn't set, and org_id = NULL is never true: a query that runs
-- outside forTenant sees no rows at all. It fails closed.

DO $$
DECLARE
  company_table text;
BEGIN
  FOREACH company_table IN ARRAY ARRAY[
    'public.categories', 'public.products', 'public.customers', 'public.orders',
    'public.order_items', 'staging.flat_sales', 'staging.sales_1nf',
    'staging.orders_2nf', 'staging.order_lines_2nf'
  ]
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
