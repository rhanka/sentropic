# @sentropic/pages

Sentropic Pages product: publication flow, reader shell, and artifacts v1
serving. The M1 mechanical relocation moved the implementation from
`sentropic-apps` `apps/pages` at commit `176512a` byte-identically into this
package (see the relocation commit; the SHA-256 source-equivalence proof is
retained with the PR 03 evidence).

## Layout (preserved from `apps/pages`)

- `core/src/` — shared ports and profile contracts.
- `server/` — HTTP server, router, adapters, v1 artifacts integration,
  comments integration (with its nested `server/comments` lock), and applied
  SQL migrations (`server/v1/migrations/`).
- `shell/svelte/` — browser shell, host, and entry point (`serve.ts`).
- `tests/` — `node --test` suites ported from `apps/pages/tests`.
- `deploy/` and `Dockerfile` — byte-identical copies kept inert with the
  relocation; they are not wired to any deployment in this repository yet.

Production mode is artifacts v1 (`PAGES_ARTIFACTS=on`, `PAGES_COMMENTS=on`).
Cluster-mesh feature integration, streaming delivery/publication, and
deployment are later lots (M2 onward), not part of this relocation.

## Scripts

- Build: `make build-pages ENV=<env>` (shell bundle into `dist/`).
- Typecheck: `make typecheck-pages ENV=<env>` (`svelte-check`).
- Test: `make test-pages ENV=<env>` (`node --test`; database suites
  self-skip without `DATABASE_URL`).
- Run: `node shell/svelte/serve.ts` (requires the production environment).

Dependencies install from the standalone package lock inside container
scratch copies (make targets); no `node_modules` is committed.
