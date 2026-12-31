# Changelog

## 0.6.0

- Add the browser-safe exchange API for offline comments, questions, answers and references.
- Bind structured choices by stable IDs and exclude imported comments from decision binding.
- Require reviewed thread-state transitions and scope damaged copies to their document.
- Preserve damaged entries when browser storage becomes writable again.
- Infer document-set language width from the data and expose references as a shared cyclic graph.

## 0.5.1

- Relicense the package under Apache-2.0 and include the release notice.

## 0.5.0

- Add the browser-safe `@sentropic/comments/decision-answer` subpath for the decision-dossier return flow (lots S1+S2, moved from rhanka/h2a #1195/#1199/#1204/#1206): the response-line grammar (`responseLine()`, `parseResponseLine()` with the optional single leading `Réponse :` label, NFC-normalized, one enclosing backtick pair stripped), the closed C7 `decision-answer` validator, the deterministic `dra:` envelope id and dedupe key (archive state included, F2), the 8 KiB body cap, the C5 binding (question map keeps `trackDecisionId`) and the pure C6.1 supersede reducer. No `node:`, hono or zod import in the subpath, so the Focus browser renderer can bundle it.

## 0.4.0

- Export the frozen plain-v1 codec and authenticated human attribution constants from the package root, and ship the digest-pinned codec specification.

## 0.3.3

- Add dedicated `@sentropic/comments/artifact-hono` Hono router (`createArtifactCommentsRouter`) over `CommentStore` for artifact comments: `threadId`-keyed thread verbs (`listThread`, `close`, `reopen`, `assign` with `null` unassign), `artifact` context filtering and target normalization, `section_key` inheritance on replies, injected per-artifact authorization port, HTTP `provenance.toolCallId` enforcement (`z.string().trim().min(1)`), and 2048-character `section_key` validation returning 400 `section_key_too_long`.

## 0.3.2

- Unify `CommentState` and `CommentEventType` on `'open' | 'closed'`.
