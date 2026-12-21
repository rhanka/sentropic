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

## Hosted Git Live

Only `LIVE_GIT_ENABLED=1` enables declaration writes and lists. Other settings
return HTTP 501 with `live_git_storage_disabled` after authorization.
Use a product token for HTTP, and `mcp:tools:invoke` plus `git:live:read` or
`git:live:write` on the generic MCP audience. Workspace-scoped MCP sessions
require declarations and mutations to target their bound `workspaceRef`.
Read-only MCP clients can list declarations and check status.

| HTTP under `/api/v1/git/v1` | Product scope | MCP tool |
| --- | --- | --- |
| POST /declarations | git:live:write | git_live_declare |
| PATCH /declarations/:declarationId | git:live:write | git_live_revise |
| GET /declarations | git:live:read | git_live_declarations_list |
| POST /declarations/:declarationId/withdraw | git:live:write | git_live_withdraw |
| GET /status | git:live:read | git_live_status |
| GET /sloc/summary | git:live:read | git_live_sloc_summary |
| GET /sloc/series | git:live:read | git_live_sloc_series |
| GET /sloc/prs | git:live:read | git_live_sloc_prs |
| GET /sloc/prs/:prNumber | git:live:read | git_live_sloc_pr_detail |

Permanent committed-code SLOC series are governed by
[Amendment D06-bis](#permanent-sloc-series-amendment-d06-bis).

Identify a worktree by declaration, clone and worktree IDs. The server derives
the tenant, principal and binding issuer. Start at declaration revision 1.
Provide a fingerprint or include `missing_history` in `identityUncertainty`.
Supply an initial binding revision of 1 for a code workspace. A patch that
names a workspace requires an increased binding revision even if the ID
is unchanged. The owner or an editor or admin of the previous workspace can
revise or withdraw. A proposed binding requires editor or admin access too.
Withdrawal requires the current revision and all four purge acknowledgements.

Lists show owned declarations and those in visible code workspaces where the
caller is a member. The default limit is 20, with a maximum of 100. Keep the
same filters and pass `nextCursor` to continue in descending update time and
ascending declaration key order. Withdrawn rows require `includeWithdrawn=true`.

Status requires viewer access or higher and a workspace ID. Use `stp git init`
if the server reports `WORKSPACE_NOT_DECLARED`. Until Engram supplies hosted
index facts, a declared workspace returns HTTP 200 with `status: "unsupported"`
and `gl6_storage_pending`. Null counts mean unknown. No private content is read.

### Permanent SLOC series (Amendment D06-bis)

This amendment supersedes `AGENT-STATS-CM r3` D06 and section 4.1 solely for
committed Git SLOC. Hosted Git Live permanently computes, stores, and serves
committed code-derived SLOC series per pull request and per UTC day, ISO week,
and calendar month under `sloc-rules/1` (`prod`, `test`, `docs`, `generated`;
physical `numstat` lines with comments included and binary files counted as `0`;
default calendar basis `default_branch`, with `merged_prs` available as an
explicit parameter).

Derived SLOC projections live in SLOC-owned companion tables (`cm_live_sloc_*`
in local SQLite and `control.live_git_sloc_*` in hosted GL6 PostgreSQL).
`RAW_LIVE_DESCRIPTOR` and `LIVE_GENERATION_DESCRIPTOR_DIGEST` remain untouched.
Retention of committed SLOC series is unbounded and survives worktree withdrawal.

The O3 privacy and provenance wall remains unchanged: Git Live stores zero agent
transcripts, zero LLM token or cost telemetry, zero raw source hunks, zero
author or committer PII, and zero author leaderboards. Only committed history is
projected (`dirtyIncluded: false`).
