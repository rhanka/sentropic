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

Suites that need PostgreSQL skip without `REMOTE_DB_SERVER_URL`. Their gate is
`test-remote-db`, which refuses any skipped test. The deployment gates need Docker
and `kubectl kustomize` only; every Node command runs in a pinned container on the
committed package lock:

| Gate | Scope |
| --- | --- |
| `test-remote-manifests` | source graph and both tier renders |
| `test-remote-pipeline` | vendored policy linter, workflow fixtures and the repository `ci.yml` |
| `test-remote-db` | the rendered migration Job script, applied twice, then the per-role database witness |
| `test-remote-image` | the production image |
| `test-remote-browser` | the RC3 ceremonies in a real browser |

A suite that reads files above this package lives in `tests/repository` under the
`.repo-test.ts` suffix, so no installation topology selects it.

## Dependencies

- `tests/image-contract.test.ts` requires exact pins that match registry entries in
  the package lock. `@sentropic/cluster-mesh` therefore stays on the published
  0.30.18 until 0.30.19 is published; `test-remote-packed` covers the candidate.
- `@sentropic/contracts` is a peer dependency: the mesh and Remote must share one
  copy, because its identifiers are nominal types.
- `make -f packages/remote/Makefile lock-remote` is the only way to author the
  package lock. It is refused in CI.

## Not relocated

The `sentropic-apps` `Makefile`, `package.json` and `package-lock.json` are replaced
by this package's wiring.

## Lots out of scope

RC3 (live UI and step-up client, `sentropic-apps` PR #57) and RC4 (migrations,
audit roles, config).
