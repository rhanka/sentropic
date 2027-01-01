# Changelog

## 0.20.1

- List the OAuth connections of the signed-in user when the Node server hands over an empty body stream. A list request that carries a body is still refused, and each refusal now names the rule it applied. A connection request holds at most 4096 bytes.

## 0.20.0

- Add opt-in OAuth registration for public assistants, product-bound approval, and registration discovery. Provisioned client policy continues to apply independently of its document check time.

## 0.19.10

- Add the opt-in `clientIdMetadataDocumentSupported` well-known option: when a host enables it, the metadata document carries `client_id_metadata_document_supported: true`; by default the document is unchanged. `OauthClientRecord` gains optional metadata-document provenance fields (document URL, digest, last check), absent on static clients.
- Consent decisions and authorization-code exchanges (plain and offline) revalidate the sealed redirect URI, scopes and resource against the client's current row, and provisioned clients need a metadata-document check no older than seven days. Narrowing or withdrawing a client therefore stops in-flight requests instead of minting under the old policy. Static clients are unaffected while their row is unchanged.
- Live client-policy revalidation now applies only to metadata-document-provisioned clients: a hand-registered static client keeps its exact legacy outcomes (dynamic-port loopback and `{callback-id}` callbacks, plain codes exchanging after a switch-off). Provisioned rows revalidate through the authorize-time redirect matcher and need a fresh document check, including at authorize itself.

## 0.19.9

- Accept `http://127.0.0.1/<path>/{callback-id}` as a registered redirect of a public client: at request time the marker stands for exactly 22 base64url characters. `matchesRegisteredRedirectUri` takes a third argument, `publicClient`, `false` by default.
- Announce `refresh_token` and `offline_access` in the metadata when the request names no client. With `client_id`, the answer stays specific to that client.
- Ignore `offline_access` instead of refusing the sign-in when the client may not renew. No refresh token is issued and the token answer omits the scope.
- Add `signInTtlSeconds`: how long a request may wait for a person who is not signed in. The consent step and a forced new sign-in keep `stateTtlSeconds` (10 minutes by default), which also applies when the new option is absent.
- Check the resource of a request against the client's allowlist on return from the sign-in, as for the scopes.
- Log a known client id that contains `/`.

## 0.19.8

- Add `readSessionForRestriction` for the host's emergency stop only, including during revocation-store outages.
- Let site-login consumers persist logout revocations across restarts with an injectable session revocation store and a PostgreSQL adapter. Store failures refuse session access and surface as a retryable logout failure.
- With a revocation store configured, `isStepUpAuthorized` stays synchronous and returns `false`; such hosts must await `checkStepUpAuthorized`.

## 0.19.7

- Relicense the package under Apache-2.0 and include the release notice.

## 0.19.6

- Make site-login compatible with erasable TypeScript syntax and current Web Crypto types. Session and cookie behavior is unchanged.
