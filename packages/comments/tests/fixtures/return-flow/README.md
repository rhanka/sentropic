# artifacts_comments_list — recorded response (test database)

`artifacts_comments_list.recorded.json` is a real JSON-RPC response from the Pages MCP endpoint `POST /api/v1/mcp/apps/pages`. It is not a production capture.

It was produced by the real server code (`createPagesServer` → `runCommentsList` → `listArtifactComments`) on a disposable PostgreSQL 17 test database, during the G1 test of sentropic-apps PR #113, on 2026-12-19.

**Sequence:**
1. The owner signs in through a fake OIDC IdP.
2. The owner publishes release 1, then release 2 through the artifacts publish operation.
3. A comment is created through the browser comments routes, pinned to the release id that `/api/comments/:id/context` returns.
4. The tool is called with a bearer token shaped like a sent-tech IdP access token: no `email` and no `email_verified` claim.

**Witness:** `items[0].threadReleaseId` equals `witness.publishedReleaseId`, the `output.releaseId` that publish returns.

**Not real data:**
- The ids come from the test.
- The body is the test string `on-second-release`. Substitute an answer line in your fixture if the parser needs one.
- `principal` is sha256(iss + NUL + sub) of the test IdP.
- No secret or token is included.

**Production capture:** a production capture needs PR #113 deployed. Without it, every real MCP call returns `not_found`, as the RED run of the same test shows. It also needs a call made with the owner's token, for example by the h2a central on a dossier that has a reply.

## Fixture 2 — `artifacts_comments_list.recorded-2.json`

Same method as fixture 1: real server code (`createPagesServer` → `runCommentsList` → `listArtifactComments`) on a disposable PostgreSQL test database, called with a bearer token shaped like an IdP access token (no `email`, no `email_verified`). It is test data, not a production capture, and contains no secret, token or cookie. It records 3 `tools/call` requests with their full JSON-RPC responses, produced by the test `return flow: ...` in `apps/pages/tests/comments-listings.test.ts` (PR stacked on #113), by setting `PAGES_RETURN_FLOW_FIXTURE_OUT=1`.

**Scenario:**
1. Owner comment on the current release, body `Réponse : D1 A · D2 B`.
2. A second user, shared as `commenter` and with reader consent granted, comments through the browser routes (`isOwner: false`).
3. The owner edits comment 1 (`editedAt` non-null). The browser mount admits creations only, so the revision is sent to the comments runtime directly.
4. An owner comment created while release 1 was current, then release 2 is published: `threadReleaseId` is the previous release (stale). The server only admits comments pinned to the current release, so a stale thread cannot be created after the new publish.
5. An owner comment whose thread is then archived with the shared archive command (`archived: true`).
6. Pagination with `limit: 2`: page 2 uses `since` = `nextCursor` of page 1 (exact resume); page 3 uses `nextCursor` of page 2 (exhausted read, resumes 120 s earlier, so items repeat).

**Witness:** `witness.publishedReleaseId` (current release) and `witness.previousReleaseId` (stale comment). Ids and the principal hashes come from the test IdP.
