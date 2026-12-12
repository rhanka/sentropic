# @sentropic/pages

Sentropic Pages product: publication flow, reader shell, and artifacts v1
serving. M1 (mechanical relocation, design r2 section 6) moved the active
implementation from `sentropic-apps` `apps/pages` at commit `176512a`
byte-identically. The evidence is executable: `equivalence.json` pins the
SHA-256 of every file under the relocated roots and names the files added after
the move, and `tests/relocation-equivalence.test.ts` fails on any drift,
addition or removal, so a functional change to a relocated file re-authors the
manifest in the commit that makes it.

## Layout (preserved from `apps/pages`)

- `core/src/` — shared ports and profile contracts.
- `server/` — HTTP server, router, adapters, v1 artifacts integration,
  comments integration, and applied SQL migrations (`server/v1/migrations/`).
- `shell/svelte/` — browser shell, host, and entry point (`serve.ts`).
- `tests/` — `node --test` suites ported from `apps/pages/tests`.
- `deploy/` and `Dockerfile` — copies of the moved originals kept for the
  deployment-coupled tests; the `Dockerfile` diverged once to install the
  workspace `@sentropic/artifacts` dependency. Canonical deployment remains in
  `sentropic-apps` until the M7 cutover decides the final home.

Production mode is artifacts v1 (`PAGES_ARTIFACTS=on`, `PAGES_COMMENTS=on`).
Legacy v0 runtime branches inside preserved dual-mode files are retired by
cleanup lot C1, not by this relocation. Cluster-mesh feature integration,
streaming delivery/publication, and deployment are later lots (M2-M7).

## Scripts

- Build: `make build-pages ENV=<env>` (shell bundle into `dist/`).
- Typecheck: `make typecheck-pages ENV=<env>` (`svelte-check`).
- Test: `make test-pages ENV=<env>` (`node --test`; database and deploy
  suites self-skip without their dedicated gates, as in the source repo).
- Run: `node shell/svelte/serve.ts` (requires the production environment).

Dependencies install from the package lock inside container scratch copies
(make targets); no `node_modules` is committed.
