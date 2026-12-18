# Unit 2 rehearsal in preprod

Use the IdP namespace `sentropic-preprod`. Set `KUBECONFIG` to the approved
context file and `API_IMAGE` to the published `ghcr.io/rhanka/sentropic-api@sha256:…`
containing `dist/scripts/oauth-remote.js`. Keep that digest for verification even
if the running API is rolled back. Suspend sync and drain running sync and
registration Jobs. Keep registration fenced until controlled reapplication.

Run from the repository root. Stop on any failure and retain each JSON receipt.

```bash
idp=(KUBECONFIG="${KUBECONFIG:?}" OAUTH_REGISTER_JOB_NAMESPACE=sentropic-preprod
     OAUTH_REGISTER_JOB_IMAGE="${API_IMAGE:?}" API_PORT=9592 UI_PORT=5892 MAILDEV_UI_PORT=1592)
make oauth-remote-job "${idp[@]}" OAUTH_REMOTE_ACTION=capture ENV=preprod
# Complete unit 1 before deletion.
make oauth-remote-job "${idp[@]}" OAUTH_REMOTE_ACTION=disable ENV=preprod
make oauth-remote-job "${idp[@]}" OAUTH_REMOTE_ACTION=verify ENV=preprod
```

Capture requires exactly `remote`, tenant `sentropic` and the single tier callback.
Disable deletes this registration in one serializable transaction. Cascades
remove codes, token metadata, refresh families and protocol consents. The same
transaction revokes live CM consents. Verify requires absence and zero grants.
Compare every other client ID and SHA-256 policy hash with capture. Repeat
verify after unit 4, using the sync guards in this release. The sync excludes
Remote policy and consent mappings even with stale allowlists. Never map
Remote to a different client ID.

For the live HTTP gate use the preprod issuer's discovery endpoints. Require
HTTP 400 and no redirect on authorize with the old callback, and HTTP 401
`invalid_client` on exchange with the retired credentials and a pre-rollback
code. Keep credentials, PKCE verifier, codes and cookies out of the transcript.
The preset cannot issue refresh tokens. The local IdP test
`api/tests/api/auth/oauth-remote-rollback.test.ts` exercises a refresh-capable
prior policy and proves both grant types fail even after same-secret recreation.
Offline JWT verifiers cannot observe a database deletion. Keep Remote fenced
and retire its session key as required by unit 1.

After unit 7 and approval, wait until all pre-disable IdP continuations have
expired (10 minutes plus clock skew from deletion, per
`packages/auth-hono/src/oauth/authorize-handler.ts:284,464`). Restore the
approved Remote host mapping. Prepare a **new** 0600 `SECRET_FILE` outside
the checkout with only these four keys. Replace both placeholders locally.

```dotenv
OAUTH_CLIENT_PRESET=remote
OAUTH_CLIENT_REDIRECT_URIS=https://preprod.remote.sent-tech.ca/auth/callback
OAUTH_CLIENT_ALLOWED_USER_IDS=<approved preprod owner subject>
OAUTH_CLIENT_SECRET=<fresh secret matching the Remote RP>
```

```bash
make oauth-register-client-job "${idp[@]}" SECRET_FILE="${SECRET_FILE:?}" ENV=preprod
make oauth-remote-job "${idp[@]}" OAUTH_REMOTE_ACTION=capture ENV=preprod
```

Remove the temporary file even on failure and check Job and Secret cleanup.
Require the full policy hash list to match the original capture. Reapply with
the fresh Remote key, repeat the old-cookie refusal and prove a new login.
