# Changelog

## 0.1.1

- Replace the read-once static `REMOTE_API_BEARER_TOKEN_REF` bearer token with
  an in-process `client_credentials` token source reusing
  `@sentropic/auth-client` (`refreshSkewSeconds: 60`, scope
  `remote:workspace-verify`).
- Add `REMOTE_API_CLIENT_ID`, `REMOTE_API_CLIENT_SECRET_REF`, and optional
  `REMOTE_API_TOKEN_ENDPOINT` configuration (validated in
  `readMondayServerConfig`; defaults token endpoint to
  `${REMOTE_API_BASE_URL}/api/v1/oauth/token`).
- Make `WorkspaceVerifierOptions.bearerToken` async-capable and add
  `onUnauthorized` so a 401 triggers `clearCache()` and a single retry before
  failing closed (`null`).
- Remove the legacy `REMOTE_API_BEARER_TOKEN_REF` static bearer path (no
  remaining callers in repository). Fail-closed behavior when configuration is
  absent is unchanged.

## 0.1.0

- Initial relocated `@sentropic/remote` package.
