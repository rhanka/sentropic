# Changelog

## 0.1.1

- Replace the read-once static `REMOTE_API_BEARER_TOKEN_REF` bearer token with
  an in-process `client_credentials` token source reusing
  `@sentropic/auth-client` (`refreshSkewSeconds: 60`, scope
  `remote:workspace-verify`, single-flight concurrent minting).
- Add `REMOTE_API_CLIENT_ID`, `REMOTE_API_CLIENT_SECRET_REF`,
  `REMOTE_API_ISSUER_URL`, `REMOTE_API_RESOURCE_URI`, and optional
  `REMOTE_API_TOKEN_ENDPOINT` configuration (validated in
  `readMondayServerConfig`; token endpoint defaults to
  `${REMOTE_API_ISSUER_URL}/api/v1/auth/oauth/token` for the standalone IdP
  mount, never derived from `REMOTE_API_BASE_URL`).
  Preprod split names (no secret values): `REMOTE_API_BASE_URL` and
  `REMOTE_API_RESOURCE_URI` = `https://preprod.sentropic.sent-tech.ca`;
  `REMOTE_API_ISSUER_URL` = `https://preprod.auth.sent-tech.ca`;
  `REMOTE_API_TOKEN_ENDPOINT` must share origin with `REMOTE_API_ISSUER_URL`
  when set explicitly (e.g. for co-located API `/api/v1/oauth/token`).
- Restore fail-closed startup: `REMOTE_API_BASE_URL` without client
  credentials is a startup config error unless the gate-only opt-in
  `REMOTE_API_ALLOW_UNAUTHENTICATED_VERIFY=true` is set (used exclusively by
  `scripts/candidate-gate.sh`).
- Make `WorkspaceVerifierOptions.bearerToken` async-capable and add
  `onUnauthorized` so a 401 triggers `clearCache()` and a single retry before
  failing closed (`null`).
- Remove the legacy `REMOTE_API_BEARER_TOKEN_REF` static bearer path (no
  remaining callers in repository). Fail-closed behavior when configuration is
  absent is unchanged.

## 0.1.0

- Initial relocated `@sentropic/remote` package.
