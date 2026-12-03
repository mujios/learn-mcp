-- 003: second normal form (2NF). Every column depends on the WHOLE key.
--
-- What breaks it in staging.sales_1nf: the key is (org_id, order_ref, line_no),
-- but order_date, customer_name, customer_email and customer_city depend only
-- on order_ref, part of the key. So an order with four lines stores its date
-- and customer four times, and nothing stops two lines of the same order from
-- disagreeing about who bought it.
--
-- The fix: move the facts about the order into a table keyed by the order,
-- and keep only the facts about the line (product, price, quantity) on the line.

CREATE TABLE staging.orders_2nf (
  org_id          text NOT NULL,
  order_ref       text NOT NULL,
  order_date      date NOT NULL,
  customer_name   text NOT NULL,
  customer_email  text NOT NULL,
  customer_city   text NOT NULL,
  PRIMARY KEY (org_id, order_ref)
);

CREATE TABLE staging.order_lines_2nf (
  org_id        text          NOT NULL,
  order_ref     text          NOT NULL,
  line_no       integer       NOT NULL,
  product_name  text          NOT NULL,
  category      text          NOT NULL,
  unit_price    numeric(10,2) NOT NULL CHECK (unit_price >= 0),
  quantity      integer       NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, order_ref, line_no),
  FOREIGN KEY (org_id, order_ref) REFERENCES staging.orders_2nf (org_id, order_ref)
);

-- One row per order, taken from its first line.
INSERT INTO staging.orders_2nf
SELECT DISTINCT ON (org_id, order_ref)
  org_id, order_ref, order_date, customer_name, customer_email, customer_city
FROM staging.sales_1nf
ORDER BY org_id, order_ref, line_no;

INSERT INTO staging.order_lines_2nf
SELECT org_id, order_ref, line_no, product_name, category, unit_price, quantity
FROM staging.sales_1nf;
