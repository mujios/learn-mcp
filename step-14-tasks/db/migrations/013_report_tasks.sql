-- 013: sales reports as MCP tasks (step 14).
--
-- A report can now cover a range of years. One that covers more than a year
-- first asks the user to confirm its size (the task's input_required state):
--   awaiting_input   waiting for that answer (input_key names the request)
--   cancelled        the user said no, didn't answer in time, was removed
--                    while it waited, or cancelled the task (tasks/cancel)
-- steps_done / steps_total give the task's progress ("5 of 24 months").

ALTER TABLE sales_reports
  ADD COLUMN to_year     integer CHECK (to_year BETWEEN 2000 AND 2100),
  ADD COLUMN input_key   text,
  ADD COLUMN steps_done  integer NOT NULL DEFAULT 0,
  ADD COLUMN steps_total integer NOT NULL DEFAULT 12;

UPDATE sales_reports SET to_year = year WHERE to_year IS NULL;
ALTER TABLE sales_reports ALTER COLUMN to_year SET NOT NULL;
ALTER TABLE sales_reports ADD CONSTRAINT sales_reports_year_range CHECK (to_year >= year AND to_year - year < 3);

ALTER TABLE sales_reports DROP CONSTRAINT sales_reports_status_check;
ALTER TABLE sales_reports ADD CONSTRAINT sales_reports_status_check CHECK (status IN (
  'running', 'awaiting_input', 'awaiting_approval', 'published', 'refused', 'expired', 'failed', 'cancelled'
));
