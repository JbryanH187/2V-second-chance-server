-- Runs once on first start of an empty data volume.
-- The primary database (relevo) is created by POSTGRES_DB; this adds the test database.
CREATE DATABASE relevo_test;
