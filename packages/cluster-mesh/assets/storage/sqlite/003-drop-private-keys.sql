-- SQLite Storage Asset 003: Drop the legacy in-database private key table (GL4-FIX1 F2).
-- 001-generations is immutable once shipped; databases written by 0.30.21 keep
-- cm_gen_private_keys (raw key hex) until this forward migration drops it.
-- The schema-version bump to 3 is recorded by applySqliteMigrations in cm_meta.

DROP TABLE IF EXISTS cm_gen_private_keys;
