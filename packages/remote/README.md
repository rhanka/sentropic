# @sentropic/remote (RC1)

Remote-control product package: server, broker, catalogue, terminal UI and audit
sinks (lot RC1 of the remote-control lane, `feat/remote-control-mesh`).

## Source of truth

`src/`, `tests/`, `deploy/sql/`, `Dockerfile` and `tsconfig.json` are byte-identical
copies of `apps/remote` in `sentropic-apps` at commit
`b0a2fcc534a182ca622a661878f7ec73e8800fbb` (origin/main, 2026-12-12). The relocation
proof is executable: `equivalence.json` pins the SHA-256 of every relocated file and
`tests/relocation-equivalence.test.ts` fails on any drift, addition or removal.

`packages/remote/Makefile`, `package.json`, `package-lock.json`, `equivalence.json`
and this file are the sentropic wiring; they are not relocated.

## Gates

Run from the repository root, `ENV` last:

```bash
make -f packages/remote/Makefile build-remote ENV=test-rc-mesh
make -f packages/remote/Makefile typecheck-remote ENV=test-rc-mesh
make -f packages/remote/Makefile test-remote ENV=test-rc-mesh
make -f packages/remote/Makefile test-remote SCOPE="tests/broker.test.ts" ENV=test-rc-mesh
```

Database suites (`*-pg.test.ts`) self-skip without `REMOTE_DB_SERVER_URL`; they run
under the sources' `test-remote-db` gate in `sentropic-apps` until lot RC4 brings the
migrations and the Job into this repository.

## Not relocated (RC1 boundary)

- `deploy/k8s/**`, `deploy/requests/**`, `deploy/ROLLBACK-r4.md`,
  `deploy/TRACEABILITY-r4.md`: deployment manifests and rollback material stay in
  `sentropic-apps` until the shared image and deployment lot (SH / Pages M7) and
  lot RC4 own them in `deploy/**` of this repository.
- `tests/manifests.test.ts`, `tests/overlay-contract.test.ts` (render the k8s
  overlays and read `.github/workflows/ci.yml`), `tests/workflow-contract.test.ts`
  and `tests/pipeline.test.ts` (assert the `sentropic-apps` workflow set,
  `tools/lint-repo.mjs` and its root `Makefile`), `tests/role-names.test.ts`
  (asserts `deploy/k8s/base/migration-job.yaml` and `deploy/requests/`),
  `tests/migration-job-pg.test.ts` (drives the rendered migration Job).
  They move with the deployment and migration lots.
- The `sentropic-apps` `Makefile` and `package-lock.json`: replaced by this package's
  wiring.

## Lots out of scope

RC2 (cluster-mesh feature registration and HTTP/WebSocket bridge), RC3 (live UI and
step-up client, `sentropic-apps` PR #57) and RC4 (migrations, audit roles, config).
