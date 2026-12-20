# @sentropic/pages

Sentropic Pages product: publication flow, reader shell, and artifacts v1
serving. The M1 mechanical relocation moved the implementation from
`sentropic-apps` `apps/pages` at commit `176512a` byte-identically into this
package, and later commits re-synced the relocated files byte-identically to
`sentropic-apps` `origin/main` at `0e48404` and then `f105a3a` (see the
relocation and re-sync commits; the SHA-256 source-equivalence proof is
retained with the PR 03 evidence).

The byte-equivalence claim covers the relocated files only. It does not
cover `package.json`, `package-lock.json`, or `Makefile`, which are
wiring-adapted for this repository (package name, private `0.0.0` version,
root make targets and standalone lock). Six source files were not relocated
because they are coupled to the `sentropic-apps` host harness rather than to
this package: `tests/manifests.test.ts` and `tests/v1-manifests.test.ts`
load a YAML parser from a host `~/repo-lint` checkout and require rendered
Kustomize output (`PAGES_RENDERED_MANIFESTS`) from a dedicated apps target;
`tests/fixtures/manifests/contract.ts` and
`tests/fixtures/manifests/v0-contract.ts` are consumed solely by those two
suites; and `tests/fixtures/v0/image-smoke.ts` with
`tests/fixtures/v0/smoke-image.sh` form the Docker deployment-image smoke
harness (bind-mounting the `apps/pages` layout and expecting the app
listening on port 8080 in a sibling container). Every other `apps/pages`
file at `f105a3a` is relocated byte-identically or listed as
wiring-adapted in the equivalence proof.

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
