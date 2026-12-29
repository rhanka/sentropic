-- Domains module: one row is one name asked by one account. Rows are never
-- deleted: they are also the history. The host creates the schema and installs
-- this file with its schema placeholder replaced.
--
-- `account_id` is for the host only and is never shown.
CREATE TABLE __DOMAINS_SCHEMA__.domains (
  id uuid PRIMARY KEY,
  scope text NOT NULL,
  name text NOT NULL,
  account_id text NOT NULL,
  target text NOT NULL,
  label text NOT NULL,
  redirect_to text,
  state text NOT NULL CHECK (state IN ('waiting_dns', 'waiting_certificate', 'active', 'attention', 'ended')),
  problem text,
  seen jsonb NOT NULL DEFAULT '[]',
  certificate_until timestamptz,
  proved_at timestamptz,
  checked_at timestamptz,
  next_check_at timestamptz,
  problem_since timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  ended_at timestamptz,
  end_reason text
);

-- One account holds a name. A request without proof is not in this index, so it blocks nobody.
CREATE UNIQUE INDEX domains_one_holder ON __DOMAINS_SCHEMA__.domains (name) WHERE proved_at IS NOT NULL AND ended_at IS NULL;
CREATE UNIQUE INDEX domains_one_request ON __DOMAINS_SCHEMA__.domains (name, account_id) WHERE ended_at IS NULL;
CREATE UNIQUE INDEX domains_one_per_target ON __DOMAINS_SCHEMA__.domains (scope, target) WHERE redirect_to IS NULL AND ended_at IS NULL;
