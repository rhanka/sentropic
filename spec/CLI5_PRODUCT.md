# Product discovery and member reads

## Deployment

Set `SENTROPIC_CLUSTER_ID` to the cluster's stable lowercase UUIDv4. Set
`SENTROPIC_CLUSTER_ORIGIN` and `SENTROPIC_CLUSTER_ISSUER` to the public HTTPS
origins of the product API and authorization server. Use origins without a
trailing slash. For separate origins, provide a comma-separated
`SENTROPIC_CLUSTER_AUTHORIZED_ORIGINS` covering all destinations, including
`SENTROPIC_CLUSTER_PAGES_RESOURCE` when Pages runs on another origin.
Pages defaults to the API origin plus `/api/v1/mcp/apps/pages`.
`SENTROPIC_CLUSTER_REVISION` defaults to 1. The default lifetime is 3600 seconds.
`SENTROPIC_CLUSTER_TTL_SECONDS` accepts integers from 1 through 86400.

The public `GET /.well-known/sentropic-cluster` response uses unsigned discovery
version 0.4 and has a five-minute cache lifetime. Invalid deployment settings
return 503. Pairing clients must support every advertised origin.
`GET /.well-known/oauth-protected-resource/api/v1` publishes the API resource,
issuer and accepted scopes. The product API and generic MCP use distinct
audiences even when hosted together.

Control migration 0025 updates the subject-restricted `h2a-cli` registration
when its existing resources identify a single known tier. It preserves
`allowed_user_ids`. Custom, mixed, empty or unrestricted registrations stay
unchanged. For a new registration use the CLI preset with explicit allowed
subjects and the three tier-specific resource indicators.

| Tier | API | Generic MCP | Pages MCP |
| --- | --- | --- | --- |
| Preprod | https://preprod.sentropic.sent-tech.ca/api/v1 | https://preprod.sentropic.sent-tech.ca/api/v1/mcp | https://preprod.pages.sent-tech.ca/api/v1/mcp/apps/pages |
| Prod | https://sentropic.sent-tech.ca/api/v1 | https://sentropic.sent-tech.ca/api/v1/mcp | https://pages.sent-tech.ca/api/v1/mcp/apps/pages |

## Member reads

Use `stp login` for a product token with `product:read`. Generic MCP callers
use `mcp:discover` for discovery and `mcp:tools:invoke` to call the tools.
The first-party chat catalog uses the artifact transport directly. Its host
tools are limited to permitted artifacts. Product tools run through the
OAuth MCP dispatcher and remain available when the artifact host is off.

| HTTP GET | MCP tool | Parameters |
| --- | --- | --- |
| `/api/v1/product/doctor` | `product_doctor_status` | Optional `workspaceId` |
| `/api/v1/product/apps` | `product_apps_list` | Optional `workspaceId`, `status`, `limit`, `cursor` |

Both return `sentropic.product/v1` with a request ID and UTC timestamp.
`stp doctor` shows the authenticated identity, live runtime generation,
mounted modules and six capability checks. Unwired backends report
unsupported checks with HTTP 200. A runtime generation never identifies
an Engram snapshot.

`stp app list` returns only registered apps visible through current membership.
Set `CM_REGISTRATION_ENABLED=1` and supply `APP_ARTIFACT_REGISTRATIONS_JSON`
to configure registrations. Availability stays unsupported until the
corresponding app can execute requests. Filter with `available`, `degraded`,
`unsupported` or `all`. Pages default to 20 items and allow 1 through 100.
Pass the opaque `nextCursor` unchanged to continue in app instance ID order.
The catalog has a null generation pin.
