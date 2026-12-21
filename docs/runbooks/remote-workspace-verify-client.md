# Remote workspace verifier client — provisioning runbook

Scope: PREPROD ONLY. Namespace `sentropic-preprod` on the sentropic side, Remote
tier in `sentropic-apps-remote-preprod`. This file carries names, refs and dates
only, never a value. Credential minting and live changes are governed owner acts;
this runbook records names and commands, not values.

## Remote workspace verifier client

The Remote workspace catalogue calls `GET /api/v1/workspaces/:id/remote-verify`
(`api/src/routes/remote-workspace-verify.ts`) with a service token carrying the
scope `remote:workspace-verify`. The route guard (`createRequireServiceAuth`)
verifies the token, then binds the caller to a tenant through the client
allowlist read at request time from `REMOTE_WORKSPACE_VERIFY_CLIENTS_JSON`
(`api/src/routes/remote-workspace-verify.ts:91-97`): a JSON object mapping
`clientId` to the list of tenant ids it may verify (`*` allowed). Absent or
invalid JSON denies everything (`403 forbidden_tenant`).

| Name | Content | Lands in |
| --- | --- | --- |
| Client id | Non-secret identifier of the Remote verifier service client (owner-chosen at provisioning, e.g. `remote-preprod-catalogue`) | `service_clients` row in the preprod IdP database (sha256 secret hash stored, never the value); allowlist key below |
| Scope | `remote:workspace-verify` (exactly this scope, least privilege) | `KNOWN_SERVICE_CLIENT_SCOPES` (`api/src/services/auth/service-client-provisioning.ts`), enforced by the registration Job |
| Resource indicator | `https://preprod.sentropic.sent-tech.ca` (preprod `OAUTH_SERVICE_RESOURCE_URI`, `deploy/k8s/overlays/preprod/patch-api-config.yaml:116`) | `resource_indicators` of the `service_clients` row; token audience the api accepts |
| Issuer | `https://preprod.auth.sent-tech.ca` (preprod `OAUTH_SERVICE_ISSUER_URL`, `deploy/k8s/overlays/preprod/patch-api-config.yaml:115`) | token issuer the service-auth guard accepts |
| Allowlist env | `REMOTE_WORKSPACE_VERIFY_CLIENTS_JSON` mapping the client id to its tenant ids | `api` ConfigMap of the tier (`deploy/k8s/overlays/preprod/patch-api-config.yaml`, rendered and rolled by stp-apps — not by this repo's branch) |
| Remote-side env (PR #1308, `packages/remote/src/main.ts`) | `REMOTE_API_CLIENT_ID` (the client id above), `REMOTE_API_CLIENT_SECRET_REF` (lowercase secret reference name), `REMOTE_API_ISSUER_URL=https://preprod.auth.sent-tech.ca`, `REMOTE_API_RESOURCE_URI=https://preprod.sentropic.sent-tech.ca`, `REMOTE_API_TOKEN_ENDPOINT` (optional) | Remote tier config in `sentropic-apps-remote-preprod` |
| Client secret | Generated at minting, 32-512 printable characters | Central 0600 `.env` recovery variable (name recorded by the owner at provisioning) and the Remote tier Secret; never printed, logged or committed |

Registration only through the governed one-off Job, never a manual SQL edit:

```bash
make oauth-register-service-client-job SECRET_FILE=<0600 env file> \
  OAUTH_SERVICE_CLIENT_JOB_NAMESPACE=sentropic-preprod KUBECONFIG=<0600> ENV=<env>
```

The `SECRET_FILE` holds only `OAUTH_SERVICE_CLIENT_*` lines: `OAUTH_SERVICE_CLIENT_ID`,
`OAUTH_SERVICE_CLIENT_SCOPES=remote:workspace-verify`,
`OAUTH_SERVICE_CLIENT_RESOURCE_INDICATORS=https://preprod.sentropic.sent-tech.ca`,
`OAUTH_SERVICE_CLIENT_SECRET`. Optional keys: `OAUTH_SERVICE_CLIENT_TENANT`
(defaults to `sentropic`) and `OAUTH_SERVICE_CLIENT_ROTATE_SECRET=true` (rotation
only, see below).
The Job image defaults to the namespace's running `api` image, so register only
after the deployed image contains `remote:workspace-verify` in
`KNOWN_SERVICE_CLIENT_SCOPES`. The Job and its temporary Secret are deleted on
exit even on failure.

Rotation follows the same governed one-off Job as registration (preprod has no
dev-compose stack): re-run the registration command above with the new secret in
the `SECRET_FILE` plus `OAUTH_SERVICE_CLIENT_ROTATE_SECRET=true` appended (the
wrapper accepts only `OAUTH_SERVICE_CLIENT_*` lines; the replacement is refused
without that flag, `api/src/services/auth/service-client-provisioning.ts:182-185`).
`make oauth-rotate-service-client` is dev-compose only (`docker-compose.dev.yml`)
and prints the plaintext secret to stdout — do not use it on preprod.

Rotation cadence: **owner placeholder** — record the mint date and the +90-day
due date here at provisioning (the provisioning constant is
`SERVICE_CLIENT_ROTATION_DAYS = 90`,
`api/src/services/auth/service-client-provisioning.ts:22`; rotate immediately on
suspected exposure). Rotation is a single-secret immediate cutover: update the
Remote tier Secret (`REMOTE_API_CLIENT_SECRET_REF`) in the same window. PR #1308
reads `REMOTE_API_CLIENT_SECRET_REF` once at Remote startup
(`packages/remote/src/main.ts:1004-1006`), so rotating the Secret requires a
Remote deployment rollout restart until lazy re-read is implemented.

## Failure modes (fail-closed reference)

- Scope absent from `KNOWN_SERVICE_CLIENT_SCOPES`: the registration Job refuses
  the client (`Refusing unknown service scopes`); no ungoverned workaround.
- `REMOTE_WORKSPACE_VERIFY_CLIENTS_JSON` unset or invalid: every verification
  refused `403 forbidden_tenant`.
- Client id absent from the allowlist, or tenant not in its list: `403 forbidden_tenant`.
- Token missing, wrong scope, wrong issuer/audience or expired: `401` from the
  service-auth guard; the Remote catalogue omits the row and audits
  `catalogue-omitted` (fail closed).
