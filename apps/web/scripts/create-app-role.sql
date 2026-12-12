-- Run once as Postgres admin (Supabase SQL Editor or psql with DATABASE_ADMIN_URL).
-- Replace <STRONG_PASSWORD> before executing.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aiwork_app') THEN
    CREATE ROLE aiwork_app LOGIN PASSWORD 'Loki5070@#it'
      NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  ELSE
    ALTER ROLE aiwork_app WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO aiwork_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO aiwork_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO aiwork_app;

-- Ensure future tables/sequences created by migrations are also accessible to aiwork_app (without ownership)
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO aiwork_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO aiwork_app;
