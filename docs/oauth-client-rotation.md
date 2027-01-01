# OAuth client secret rotation runbook (`oauth_clients`)

## Scope

Confidential OIDC clients in `oauth_clients` (e.g. `kvm-gateway`, `netbird`).
`service_clients` rotate via `oauth-rotate-service-client` instead — this runbook
does not cover them. Preprod clients rotate independently with distinct secrets.

## Cycle

- Every 90 days, or immediately on exposure.
- Rotation is an upsert with a new secret: the `client_secret_hash` is replaced
  with NO grace period. Cut over the RP in the same operation (see order below).

## Mint (names only — values never enter git, chat, tickets or messages)

Mint 32 random bytes, base64url, on the operator machine:

```
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

Constraints (the IdP Basic decoder does no URL-decoding): no `=`, `:` or `%`.
Reject any `dev-only` value — the registration script refuses it.

Write the value into the RP recovery locations by variable name:

| Client | Issuer | Client id | Client secret | Minted-at |
|---|---|---|---|---|
| `kvm-gateway` | `KVM_GATEWAY_OIDC_ISSUER` | `KVM_GATEWAY_OIDC_CLIENT_ID` | `KVM_GATEWAY_OIDC_CLIENT_SECRET` | `KVM_GATEWAY_OIDC_SECRET_MINTED_AT` |
| `netbird` | `NETBIRD_OIDC_ISSUER` | `NETBIRD_OIDC_CLIENT_ID` | `NETBIRD_OIDC_CLIENT_SECRET` | `NETBIRD_OIDC_SECRET_MINTED_AT` |
| oauth2-proxy cookie (local to the RP, not the IdP) | — | — | `KVM_GATEWAY_COOKIE_SECRET` | — |

Recovery copy: same variable names in the sentropic `.env` (0600), per the four
locations convention. The IdP stores only the sha256 (`printf '%s'`, never `echo`).

## Rotate (governed Job path)

1. Prepare a 0600 env file with ONLY the `OAUTH_CLIENT_*` variables for this
   client (`OAUTH_CLIENT_ID`, `OAUTH_CLIENT_NAME`, `OAUTH_CLIENT_REDIRECT_URIS`,
   `OAUTH_CLIENT_SCOPES`, `OAUTH_CLIENT_TOKEN_AUTH=client_secret_basic`,
   `OAUTH_CLIENT_SECRET`, plus `OAUTH_CLIENT_REQUIRED_ACR` /
   `OAUTH_CLIENT_ALLOWED_USER_IDS` when the client carries a policy).
2. Run `make oauth-register-client-job SECRET_FILE=<0600 env file>
   OAUTH_REGISTER_JOB_NAMESPACE=<tier namespace> KUBECONFIG=<0600 kubeconfig> ENV=<env>`
   (BR45-EX1, BROJIMG-EX1) against the tier cluster. `require-kubeconfig` fails
   closed without `KUBECONFIG`, and the namespace has no default, so production is
   never targeted by accident. The Job runs the image of that
   namespace's own `api` Deployment (`OAUTH_REGISTER_JOB_IMAGE=<image>` overrides
   it), so the script matches the tier's schema. It creates the temporary
   `oauth-client-registration` Secret from the file, applies the versioned Job
   (`deploy/k8s/base/36-oauth-register-client-job.yaml`, rendered with that image
   and never edited), waits for completion, prints the Job logs, then deletes the
   Job and the temporary Secret.
   Omitting `OAUTH_CLIENT_REQUIRED_ACR` / `OAUTH_CLIENT_ALLOWED_USER_IDS`
   preserves the stored policy (rotation never wipes it); providing them
   replaces it. The Job output prints the effective `required ACR` and
   `allowed user IDs` — verify them before cutting over.
3. IMMEDIATELY update the RP `.env` with the new secret and restart the RP.
   Between step 2 and this restart, the RP cannot authenticate (no grace period).
4. Verify: fresh RP login issues tokens; old secret returns `invalid_client`.
5. Record the new `*_OIDC_SECRET_MINTED_AT` date in both `.env` copies.

## Rollback

Re-run steps 1–5 with the previous secret value (kept in the 0600 recovery
copy until the new secret is verified). The upsert restores the old hash.

## Switch off one public client
The command-line agents of Pages use two rows: `pages-mcp`, and one for agy (Antigravity). Switching them all off takes both files, one Job run each; one file alone leaves the other row on. `h2a-cli`, which its owner alone can use, has a row of its own and needs its own file.
Use the normal registration Job and these exact 0600 off files (no resource-indicators key: absent parses to `[]`, default-deny). For `pages-mcp`:
```
OAUTH_CLIENT_ID=pages-mcp
OAUTH_CLIENT_NAME=Pages MCP
OAUTH_CLIENT_TOKEN_AUTH=none
OAUTH_CLIENT_GRANT_TYPES=authorization_code
OAUTH_CLIENT_SCOPES=disabled
OAUTH_CLIENT_REQUIRE_TENANT=false
OAUTH_CLIENT_REDIRECT_URIS=https://pages.sent-tech.ca/mcp-disabled
```
For agy:
```
OAUTH_CLIENT_ID=https://antigravity.google/oauth/client-metadata.json
OAUTH_CLIENT_NAME=Antigravity (Pages MCP)
OAUTH_CLIENT_TOKEN_AUTH=none
OAUTH_CLIENT_GRANT_TYPES=authorization_code
OAUTH_CLIENT_SCOPES=disabled
OAUTH_CLIENT_REQUIRE_TENANT=false
OAUTH_CLIENT_REDIRECT_URIS=https://pages.sent-tech.ca/mcp-disabled
```
Run, once per file, `make oauth-register-client-job SECRET_FILE=<0600 off file> OAUTH_REGISTER_JOB_NAMESPACE=<ns> KUBECONFIG=<0600 kubeconfig> ENV=<env>`.
Refused at once for each row switched off (the narrowing fires trigger `oauth_refresh_client_invalidate`, 0022, reason `policy_denied`): every former redirect (400, with or without `resource`), the Pages scopes (`invalid_scope` at the remaining redirect), every issued refresh token, and every issued offline code (deleted).
Still valid: a plain code without `offline_access` issued just before exchanges for its remaining 60 s (mints a token to the sealed resource, no refresh token); an issued access token verifies statelessly until its `exp` (at most 3600 s). Count the switch-off as complete ten minutes after the Job, plus the life of the access tokens.
Restore: re-run the same Job once per row, with its normal registration file (new sign-ins work, revoked families stay revoked). Both files hold `OAUTH_CLIENT_TOKEN_AUTH=none`, `OAUTH_CLIENT_GRANT_TYPES=authorization_code,refresh_token`, `OAUTH_CLIENT_REQUIRE_TENANT=false`, `OAUTH_CLIENT_SCOPES=pages:artifacts:read,pages:artifacts:write,offline_access` and `OAUTH_CLIENT_RESOURCE_INDICATORS=https://pages.sent-tech.ca/api/v1/mcp/apps/pages`, with the ID and name of the off file. On preprod, the resource host is `preprod.pages.sent-tech.ca`. Return addresses (`OAUTH_CLIENT_REDIRECT_URIS`, comma-separated on one line):
- `pages-mcp`, six addresses: `https://claude.ai/api/mcp/auth_callback`, `https://claude.com/api/mcp/auth_callback`, `http://127.0.0.1/callback`, `http://localhost:33418/callback`, `http://127.0.0.1/callback/oR3tAGjv5qe4` (preprod: `http://127.0.0.1/callback/dVofgff1j-l4`), `http://127.0.0.1/oauth/callback/{callback-id}`.
- agy, one address: `https://antigravity.google/oauth-callback`.

The Job replaces the stored addresses, scopes and resources: before switching off, compare the stored row with these values and keep a copy of what differs. `OAUTH_CLIENT_ALLOWED_USER_IDS` need not be repeated — checked: the program preserves the stored allowlist when it is empty or absent (`resolvePolicyUpdate`); give it only to replace it.

## Allowlisted client metadata documents (Pages pilot)

Assistants whose clients publish a metadata document can be provisioned into
`oauth_clients` from that document instead of a hand-made row. This is off
until a tier opts in; existing static clients (including `pages-mcp`) are
untouched either way.

Per tier:

1. Apply migration `0052_oauth_clients_client_metadata_document` on the tier
   database with the normal deploy migration step.
2. Set `OAUTH_CLIENT_DOCUMENTS_ALLOWLIST_JSON` on the tier IdP api environment
   (the same secret/config that carries the tier database settings). One JSON
   array entry per approved document; local policy lives here, never in the
   fetched document. Preprod ChatGPT entry (prod: resource host
   `pages.sent-tech.ca` instead of `preprod.pages.sent-tech.ca`):

   ```json
   [{"clientId":"https://chatgpt.com/oauth/client.json","label":"ChatGPT","redirectUris":["https://chatgpt.com/connector_platform_oauth_redirect"],"resource":"https://preprod.pages.sent-tech.ca/api/v1/mcp/apps/pages","scopes":["pages:artifacts:read","pages:artifacts:write"],"refresh":true,"requireTenant":false}]
   ```

   `refresh:true` adds the `offline_access` scope and the `refresh_token`
   grant, and requires the document to grant `refresh_token` itself. A second
   entry (for example Claude) is added the same way, with its confirmed
   document URL and callback. Scopes outside the two Pages scopes, non-443
   ports, comma-bearing URIs and resources other than the Pages path are
   refused. A malformed allowlist fails api startup. Discovery advertises
   `client_id_metadata_document_supported` only while a provisioned row for
   an allowlisted entry is usable (fresh document check), so step 3 is what
   turns it on.
3. Run the provisioning entry against the tier database: in the api image,
   `node dist/scripts/oauth-provision-client-documents.js` (the registration
   Job shape in `deploy/k8s/base/36-oauth-register-client-job.yaml` with this
   command; locally in `api/`, `npm run oauth:provision-client-documents`).
   The pod needs the tier database env plus egress to postgres and to the
   document hosts on 443. Run it after step 2 and again on a schedule (for
   example daily) so checks stay recent: managed clients stop being spent
   once their last successful check is over seven days old. Output is one
   line per client: `create`, `revalidate`, `promote`, `review_required`,
   `refuse_unmanaged` or `disable`; the run exits non-zero when any client
   fails. Every run also narrows off managed rows whose entry left the
   allowlist or whose fetched document failed validation, revoking their
   consents, codes and token rows (a withdrawn row's digest stamp is
   cleared). A fetch failure alone never disables a row; it is reported and
   leaves the last validated state in place.
4. Discovery follows provisioning with no restart: while a usable row
   exists, `/.well-known/openid-configuration` advertises
   `client_id_metadata_document_supported`. Restart/redeploy the api only
   when the allowlist environment itself changes.
5. If a run reports `review_required`, the document changed since the last
   check: review its redirect URIs, grant types and auth methods, update the
   allowlist entry if the change is approved, then rerun with
   `OAUTH_CIMD_PROMOTE_DIGEST=<digest printed in the output>`. If it reports
   `refuse_unmanaged`, a hand-made row already uses that client id: remove
   that row through the normal registration path first (this pilot never
   adopts a static row), then rerun.
6. To withdraw a client: remove its entry from the allowlist (and from the
   api environment), then run the entry once; the managed row is narrowed
   off with the switch-off values above and its grants are revoked.
   Re-adding the entry later needs a promoted digest (step 5).

## Account approval (governed Job path, `cm-account-approve-job`)

Operator path to approve a `cm_identity` account or change its global role when
no admin_app browser session is available to call
`POST /api/v1/admin/identity/users/:id/approve`. The script
(`api/src/scripts/cm-account-approve.ts`) calls the same service as that route
(`changeCmAccountAsAdmin`, approve action): the `account.approved` audit event,
the custody profile approval fields and the subject revision are written exactly
as by the admin API. Run it only on a recorded owner authorization.

The Job starts through the A4 launcher (`/run/cm-runtime/launch.mjs --script
cm-account-approve`), which composes the email-code HMAC custody exactly as for
the api pod. It runs only in a namespace that carries the A4 runtime: ConfigMap
`sentropic-a4-runtime`, Secret `email-code-hmac` and the Q-K policy keys in
ConfigMap `api`. Elsewhere the pod does not start or the launcher exits with
`hmac_composition_failed` before the script runs. The launcher comes from the
namespace ConfigMap, applied by continuous deployment, not from the operator
checkout: a launcher older than the `--script` mode would start
`dist/index.js` instead (a second api with migrations and a lock purge). The
wrapper therefore refuses to create anything unless the namespace ConfigMap
serves the `--script` mode (read-only preflight, BRCMAL-EX1).

1. Prepare a 0600 env file with exactly these four lines (ids, no secret):
   `CM_ACCOUNT_APPROVE_ACTOR_ID` (an active admin_app account with a custody
   profile), `CM_ACCOUNT_APPROVE_USER_ID` (the target; must differ from the
   actor), `CM_ACCOUNT_APPROVE_ROLE` (`admin_app`, `admin_org`, `editor` or
   `guest`), `CM_ACCOUNT_APPROVE_REASON` (non-empty, at most 256 characters;
   cite the authorization record).
2. Run `make cm-account-approve-job SECRET_FILE=<0600 env file>
   CM_ACCOUNT_APPROVE_JOB_NAMESPACE=<ns> KUBECONFIG=<0600 kubeconfig> ENV=<env>`
   (BRCMA-EX1). The wrapper refuses any other key in the file, resolves the image
   from the namespace's `api` Deployment, creates the temporary
   `cm-account-approval` Secret, applies `deploy/k8s/base/38-cm-account-approve-job.yaml`
   annotated with `sentropic.io/approval-reason`, prints a receipt line (image,
   reason) and the Job log, then deletes the Job and the Secret, even on failure.
3. The Job prints one JSON line `{userId, roleBefore, roleAfter, status}` and
   exits non-zero on any refusal (self-approval, missing or invalid variable,
   unknown target, actor not an active admin_app, missing custody profile).
   A `kubectl wait` timeout (slow image pull) does not mean the approval was
   not committed: rerun the Job and read `roleBefore` in the JSON line.
4. Keep the receipt line and the JSON line in the run report: the cluster-mesh
   `account.approved` audit event carries the actor and the subject but no
   reason field, so the reason is persisted only in that report.

Rollback: run the Job again with the previous role (`roleBefore`) and an actor
other than the target.
