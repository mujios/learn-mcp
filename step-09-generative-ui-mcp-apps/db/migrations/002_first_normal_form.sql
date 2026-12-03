-- 002: first normal form (1NF). One value per cell, no repeating groups.
--
-- What breaks it in staging.flat_sales: product_name, category, unit_price and
-- quantity sometimes hold a list ("Basmati Rice 5kg; Bath Soap 4pk"). A list
-- in a cell can't be summed, joined or constrained, so "how many bags of rice
-- did we sell?" silently misses those rows.
--
-- The fix: split every list into one row per product, give each value a real
-- type (date, numeric, integer), and give the table a key. An order line is
-- identified by its order and its position in the order: (org_id, order_ref, line_no).

CREATE TABLE staging.sales_1nf (
  org_id          text          NOT NULL,
  order_ref       text          NOT NULL,
  line_no         integer       NOT NULL CHECK (line_no > 0),
  order_date      date          NOT NULL,
  customer_name   text          NOT NULL,
  customer_email  text          NOT NULL,
  customer_city   text          NOT NULL,
  product_name    text          NOT NULL,
  category        text          NOT NULL,
  unit_price      numeric(10,2) NOT NULL CHECK (unit_price >= 0),
  quantity        integer       NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, order_ref, line_no)
);

INSERT INTO staging.sales_1nf
SELECT
  f.org_id,
  f.order_ref,
  -- Number the lines of each order in the order they appear in the sheet.
  row_number() OVER (PARTITION BY f.org_id, f.order_ref ORDER BY f.row_no, item.position)::integer,
  f.order_date::date,
  trim(f.customer_name),
  trim(f.customer_email),
  trim(f.customer_city),
  trim(item.product_name),
  trim(item.category),
  trim(item.unit_price)::numeric(10,2),
  trim(item.quantity)::integer
FROM staging.flat_sales AS f
-- unnest() over several arrays walks them side by side: the first product
-- with the first category, price and quantity, and so on.
CROSS JOIN LATERAL unnest(
  string_to_array(f.product_name, ';'),
  string_to_array(f.category, ';'),
  string_to_array(f.unit_price, ';'),
  string_to_array(f.quantity, ';')
) WITH ORDINALITY AS item(product_name, category, unit_price, quantity, position);
