-- SPDX-License-Identifier: Apache-2.0

CREATE TABLE IF NOT EXISTS site_session_revocations (
  site_session_id text PRIMARY KEY,
  expires_at_ms bigint NOT NULL
);

CREATE INDEX IF NOT EXISTS site_session_revocations_expiry_idx
  ON site_session_revocations (expires_at_ms);
