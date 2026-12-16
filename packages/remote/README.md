# @sentropic/remote (RC1 + RC2)

Remote-control product package: server, broker, catalogue, terminal UI and audit
sinks (RC1), plus its Cluster Mesh feature: namespace module, HTTP transport and
WebSocket/trunk upgrade bridge (RC2). The package is private and is not published.

## Source of truth

The 77 files listed in `equivalence.json` (`src/`, `tests/`, `deploy/sql/`,
`Dockerfile`, `tsconfig.json`) are byte-identical copies of `apps/remote` in
`sentropic-apps` at commit `b0a2fcc534a182ca622a661878f7ec73e8800fbb`. The
relocation proof is executable: `equivalence.json` pins the SHA-256 of every
relocated file, lists every post-relocation addition by name, and
`tests/relocation-equivalence.test.ts` fails on any drift, addition or removal.

The 17 additions are the RC2 sources (`src/server/feature.ts`, `mesh.ts`,
`mesh-transport.ts`, `mesh-upgrade.ts`, `stream-bridge.ts`) and 12 test files.
`Makefile`, `package.json`, `package-lock.json`, `equivalence.json` and this file
are the sentropic wiring; they are not relocated.

## Cluster Mesh feature

- The module owns the `/apps` namespace, which the Remote public origin maps to `/`.
  `@sentropic/cluster-mesh` owns the mount resolver (`./hono/mounts`) and the
  upgrade bridge (`./hono/upgrade-bridge`); this package consumes the namespace
  contract and duplicates neither.
- A disabled feature creates no factory, no route and no upgrade path.
- WebSocket and trunk upgrades reuse the dedicated server's broker, with bounded
  backpressure, disconnect propagation and generation drain.

## Gates

Run from the repository root, `ENV` last:

```bash
make -f packages/remote/Makefile build-remote ENV=test-remote
make -f packages/remote/Makefile typecheck-remote ENV=test-remote
make -f packages/remote/Makefile lint-remote ENV=test-remote
make -f packages/remote/Makefile test-remote ENV=test-remote
make -f packages/remote/Makefile test-remote SCOPE="tests/broker.test.ts" ENV=test-remote
make -f packages/remote/Makefile test-remote-workspace ENV=test-remote
make -f packages/remote/Makefile test-remote-packed ENV=test-remote
```

| Gate | Installation | Cluster Mesh under test |
| --- | --- | --- |
| `test-remote` | package lock, registry packages only | published 0.30.18 plus the workspace bridge sources |
| `test-remote-workspace` | root lock, hoisting and root overrides | nested 0.30.18 plus the workspace bridge sources |
| `test-remote-packed` | package lock with the contracts and cluster-mesh archives packed from the same commit | packed candidate, through its `./hono/upgrade-bridge` export |

Suites that need PostgreSQL skip without `REMOTE_DB_SERVER_URL` (35 tests). Their
gate, `test-remote-db`, stays in `sentropic-apps` until lot RC4 brings the
migrations and the Job into this repository.

## Dependencies

- `tests/image-contract.test.ts` requires exact pins that match registry entries in
  the package lock. `@sentropic/cluster-mesh` therefore stays on the published
  0.30.18 until 0.30.19 is published; `test-remote-packed` covers the candidate.
- `@sentropic/contracts` is a peer dependency: the mesh and Remote must share one
  copy, because its identifiers are nominal types.
- `make -f packages/remote/Makefile lock-remote` is the only way to author the
  package lock. It is refused in CI.

## Not relocated

- `deploy/k8s/**`, `deploy/requests/**`, `deploy/ROLLBACK-r4.md`,
  `deploy/TRACEABILITY-r4.md`: deployment manifests and rollback material stay in
  `sentropic-apps` until the deployment lots own them in this repository.
- `tests/manifests.test.ts`, `tests/overlay-contract.test.ts` (render the k8s
  overlays and read `.github/workflows/ci.yml`), `tests/workflow-contract.test.ts`
  and `tests/pipeline.test.ts` (assert the `sentropic-apps` workflow set,
  `tools/lint-repo.mjs` and its root `Makefile`), `tests/role-names.test.ts`
  (asserts `deploy/k8s/base/migration-job.yaml` and `deploy/requests/`),
  `tests/migration-job-pg.test.ts` (drives the rendered migration Job).
  They move with the deployment and migration lots.
- The `sentropic-apps` `Makefile`, `package.json` and `package-lock.json`: replaced
  by this package's wiring.

## Lots out of scope

RC3 (live UI and step-up client, `sentropic-apps` PR #57) and RC4 (migrations,
audit roles, config).
