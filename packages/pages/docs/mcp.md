# Pages MCP server

The Pages MCP server exposes the publishing tools over Streamable HTTP behind
OAuth, so an MCP client can list the available tools and publish a page under
the signed-in account.

Resource URIs (the token audience is exactly the URI of the tier):

- production: `https://pages.sent-tech.ca/api/v1/mcp/apps/pages`
- preprod: `https://preprod.pages.sent-tech.ca/api/v1/mcp/apps/pages`

## Claude Code

```bash
claude mcp add --transport http --client-id pages-mcp --callback-port 33418 pages https://pages.sent-tech.ca/api/v1/mcp/apps/pages
```

For preprod, use the preprod URL with the same client ID and callback port.
The following redirect URIs are registered for `pages-mcp` (confirmed in
preprod, alongside the hosted-client callbacks):

- `https://claude.ai/api/mcp/auth_callback`
- `https://claude.com/api/mcp/auth_callback`
- `http://127.0.0.1/callback` (RFC 8252 loopback)
- `http://localhost:33418/callback` (fixed callback port documented for CLI use)

Keep the default port so the sign-in can return to the CLI.

## Claude Desktop and hosted clients

Add a connector with the resource URI above. Enter the client ID `pages-mcp`
in the Advanced settings. The client discovers the authorization server from
the `WWW-Authenticate: resource_metadata="..."` challenge on the resource,
then follows the protected-resource metadata to the authorization server
metadata.

## Sign-in and consent

The first connection opens the sign-in page (passkey) and a consent screen
for the `pages:artifacts:read` and `pages:artifacts:write` scopes. Consent is
remembered per account, client and scopes, so later connections skip it.

The account must have signed in to the Pages site once (same tier) before
MCP tool calls work: the site sign-in creates the approved principal row the
tool executor gates on. A user whose first Pages contact is from Claude
passes OAuth and scope checks and sees `tools/list`, but every `tools/call`
answers `access_denied` until that one site sign-in happens. Afterwards MCP
calls work without further browser steps (except delete, below).

Publishing needs the write scope; listing and reading work with the read
scope. A token with neither scope is refused with `insufficient_scope`, and a
token for another audience is refused with `invalid_token`.

## Refresh and restart

After the single passkey sign-in, publishing needs no browser: the client
uses the refresh grant to mint new access tokens automatically, and a
restarted session reconnects with the stored credentials and no new passkey.
Refresh tokens rotate on every use and the whole family expires after 15
days, so a passkey sign-in is needed at most once every 15 days.
If a call answers 401, refresh the access token and retry the same call.

## Size of a publication

`artifacts_publish` and the bundle tools carry the files in the JSON of the call.
One call holds at most 3 MiB of text, or 1.5 MiB of inline `bytes`, for all its
files. Text and bytes share one budget: 1.5 MiB of text leaves room for
0.75 MiB of bytes. The same limits apply to `/api/artifacts_publish`.

Above a limit the answer is 413 `json_content_too_large`. Then use one of these,
which keep their limits (32 MiB a file, 64 MiB a release):

- the signed upload: `artifacts_create_upload`, a PUT of the file,
  `artifacts_commit_upload`, then `artifacts_publish_bundle` with the `uploadId`;
- the publication form of the site, with an HTML file or a ZIP.

These limits are lower than before: an image of 1.5 to 2 MiB sent as inline
`bytes` is now refused, and so is a single text slightly above 3 MiB. Larger
calls could end the Pages process. Both values are in `server/body-admission.ts`.

`artifacts_publish` with `edits` loads every file of the version it edits. Above 10 MiB
of text or 14 MiB of other files, with one shared budget, the answer is 413
`release_too_large_to_edit`: publish the whole page again. Such an edit already failed
before, and ended the Pages process.

One large body is handled at a time. A call that reads stored files (a commit of a
large file, a bundle, a revert, an edit) waits for its turn, up to 45 seconds. Small
files do not wait, so several files can be committed at once. A large body that is
itself in the request does not wait. The waiting calls hold 4 MiB of JSON at most, and
1 MiB for one account. When there is no place, the answer is 503
`upload_busy` with `Retry-After`: send the same request again after that delay.

When another upload already holds a path of the artifact, a commit is refused. The upload
page gets 409 `path_already_staged`. `artifacts_commit_upload` answers 422
`verification_failed`: from `@sentropic/artifacts` 0.2.36 on, `details.variant` is
`path_already_staged`; before, the reason says `size/digest/MIME mismatch`. In all these
cases, commit the same `uploadId` again with another path.

## Delete keeps a browser confirmation for now

`artifacts_delete` exists, but completing it needs one browser step under
the site session cookie. The first `tools/call` answers with
`confirmation_required` and a `managementUrl` (valid 10 minutes); opening
that URL shows a Confirm-deletion page, and confirming there (POST) approves
the deletion. A repeat MCP `tools/call` with the same arguments plus the
returned `confirmationRef` then deletes. The approve route explicitly rejects
Bearer credentials and resolves the actor from the site session, so there is
no MCP-only delete today.

Why: delete is the one irreversible, destructive gate, and it predates this
MCP work. Deleting from Claude alone comes after per-workspace isolation,
with a traceable elicitation (a confirmation chained to a decision-request
tool) — until then the browser step stays.

## Troubleshooting

- `401 invalid_token` with a `resource_metadata` parameter: follow that URL;
  it serves the protected-resource metadata (`resource`, `authorization_servers`,
  `scopes_supported`). Tokens with a missing or past `exp`, a missing `sub`,
  or a non-EdDSA algorithm are refused here too.
- `403 insufficient_scope`: the token lacks the scope the tool needs; sign in
  again consenting to both scopes.
- `tools/call` answering `access_denied` on every tool despite a successful
  sign-in and consent: the account has never signed in to the Pages site
  itself — open the site once in a browser (same tier), then retry the MCP
  calls.
- Tool calls need `Content-Type: application/json` and the `Authorization:
  Bearer <token>` header on every request.
