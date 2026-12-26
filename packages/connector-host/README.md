# @sentropic/connector-host

Pure provider-agnostic mount for `@sentropic/mcp-platform` connector adapters with injected
deny-by-default host ports.

## Public API

- `.` (root) — `mountConnectorHost`, `createConnectorAdminRouter` and the host port contracts
  (`ConnectorHostDriver`, `ConnectorHostExposurePolicy`, `AccountResolver`, `AuditPort`,
  `SecretPort`, `TenantWorkspaceResolver` and their request/resolution types).
- `./hono` — the Hono admin router factory (`createConnectorAdminRouter`) with its adapter
  contracts (`ConnectorAdminProviderAdapter`, `ConnectorAccountLimitAdapter`,
  `CreateConnectorAdminRouterOptions`).

The host mount is deny-by-default: every port is injected by the consumer, and no provider
credential or network access is held by this package.

## License

Apache-2.0. See [LICENSE](LICENSE).
