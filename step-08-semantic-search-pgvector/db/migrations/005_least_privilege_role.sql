-- 005: stockroom_app, the least-privilege role the Worker connects as.
--
-- Two roles, two jobs:
--   the owner (neondb_owner) runs these migrations: it owns the tables and
--     can change the schema. Only scripts on your machine use it.
--   stockroom_app is what the Worker (through Hyperdrive) logs in as. It can
--     read the business tables and add orders, and nothing else: no schema
--     changes, no UPDATE, DELETE or TRUNCATE, and no BYPASSRLS, so row-level
--     security (migration 006) always applies to it.
--
-- The role is created here WITHOUT a password and unable to log in.
-- `yarn db:app-role` gives it a long random password and LOGIN, and writes
-- its connection string to .env, so no password is ever in a committed file.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT;
  END IF;
END
$$;

-- Start from nothing, then grant exactly what the tools need.
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM stockroom_app;
REVOKE ALL ON ALL TABLES IN SCHEMA staging FROM stockroom_app;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM stockroom_app;

GRANT USAGE ON SCHEMA public TO stockroom_app;
GRANT USAGE ON SCHEMA staging TO stockroom_app;

-- Reads: the catalog, customers and sales.
GRANT SELECT ON categories, products, customers, orders, order_items TO stockroom_app;
-- compare_designs reads the original spreadsheet, and only that staging table.
GRANT SELECT ON staging.flat_sales TO stockroom_app;
-- create_order adds an order and its lines. No UPDATE or DELETE: no tool needs them yet.
GRANT INSERT ON orders, order_items TO stockroom_app;
-- orders.order_id is an identity column; inserting needs its sequence.
GRANT USAGE ON SEQUENCE orders_order_id_seq TO stockroom_app;

-- Functions: nothing in our schemas is callable by everyone by default.
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA staging REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- TRUNCATE ignores row-level security: it empties a table for every company
-- at once. stockroom_app was never granted it; the owner gives it up too, so
-- a slip in a migration or a console session can't wipe every company's data.
-- (An owner can grant it back on purpose, which is the point: on purpose.)
REVOKE TRUNCATE ON ALL TABLES IN SCHEMA public FROM CURRENT_USER;
REVOKE TRUNCATE ON ALL TABLES IN SCHEMA staging FROM CURRENT_USER;
