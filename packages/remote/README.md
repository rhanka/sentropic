# @sentropic/remote

Remote-control product package: server, broker, catalogue, terminal UI and audit
sinks (RC1), plus its Cluster Mesh feature: namespace module, HTTP transport and
WebSocket/trunk upgrade bridge (RC2). The package is private and is not published.

## Source of truth

The files pinned in `equivalence.json` (`src/`, `tests/`, `deploy/`,
`Dockerfile`, `tsconfig.json`) were relocated from `apps/remote` in
`sentropic-apps` at commit `b0a2fcc534a182ca622a661878f7ec73e8800fbb`. The
baseline is executable: `equivalence.json` pins the current SHA-256 of every
relocated file, lists every post-relocation addition by name, and
`tests/relocation-equivalence.test.ts` fails on any drift, addition or removal.

The additions include the Cluster Mesh feature (`src/server/feature.ts`, `mesh.ts`,
`mesh-transport.ts`, `mesh-upgrade.ts`, `stream-bridge.ts`), the deploy documents and tests.
`Makefile`, `scripts/`, `package.json`, `package-lock.json`, `equivalence.json` and this file
are the sentropic wiring; they are not relocated.

## Cluster Mesh feature

- The module owns the `/apps` namespace, which the Remote public origin maps to `/`.
  `@sentropic/cluster-mesh` owns the mount resolver (`./hono/mounts`) and the
  upgrade bridge (`./hono/upgrade-bridge`); this package consumes the namespace
  contract and duplicates neither.
- The shipped entrypoint (`src/main.ts`) serves its public listener through this
  composition (`src/server/mesh-host.ts`): one runtime generation per process, the
  feature at the origin root through the mesh plugin, both WebSocket paths through
  the upgrade bridge. No other listener carries Remote; only the private health
  port stays outside the mesh.
- A disabled feature creates no factory, no route and no upgrade path.
- WebSocket and trunk upgrades reach the broker with bounded backpressure,
  disconnect propagation and generation drain.
- On its own origin, the host passes `dedicatedOriginClaims` (`/`, `/assets`,
  `/api/v1`) as `claims`. `/` claims the exact root only, never a wildcard: any
  path outside the claims stays with the host. Every other spelling of a root
  claim is rejected at preparation.
- Every invocation carries the generation of the bound runtime. A verified
  context from another generation is refused with 403, on HTTP and on upgrades.
- A drain, an admission timeout and a departed client cancel a pending admission.
  `maxPendingUpgradeAdmissions` counts authority operations until they settle, so
  an authority that never answers keeps upgrades refused with 503.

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
| `test-remote-packed` | package lock re-resolved by npm with the contracts and cluster-mesh archives packed from the same commit | packed candidate, through its `./hono/upgrade-bridge` export |

`test-remote-packed` installs both archives together in an isolated copy of the
package, through the frozen registry of `scripts/ci/locked-consumer.mjs`. Then
`scripts/verify-packed-consumer.mjs` checks the resolved versions and integrity,
the single contracts copy and `npm ls`, before the build and the suite.

Suites that need PostgreSQL skip without `REMOTE_DB_SERVER_URL`. Their gate is
`test-remote-db`, which refuses any skipped test. The deployment gates need Docker
and `kubectl kustomize` only; every Node command runs in a pinned container on the
committed package lock:

| Gate | Scope |
| --- | --- |
| `test-remote-manifests` | source graph and both tier renders |
| `test-remote-pipeline` | vendored policy linter, workflow fixtures and the repository `ci.yml` |
| `test-remote-db` | the rendered migration Job script, applied twice, then the per-role database witness |
| `build-remote-image` | the Node 26 candidate image, from the packed contracts and cluster-mesh archives |
| `test-remote-image` | that image under the rendered pod contract: startup, durable audit append, restart, wrong writer DSN |
| `test-remote-browser` | that image driven by a real Chromium: sign-in, control, refusal, cancellation, two tabs at once, challenge expiry, grant expiry |
| `test-remote-interop` | that image holding a trunk with the published h2a workstation client: handshake, renewal, kill, hard expiry, drain |

The last three never rebuild: they run `REMOTE_IMAGE` (default `sentropic-remote:$(ENV)`)
as built or pulled, on a database the real migration Job prepared. The browser gate
puts the edge rules of the platform request in front of it and the identity provider
on its own origin. It waits for the two real 300-second expiries. Screenshots and
certificates stay in `tmp/remote-candidate-run-<ENV>/gate`.

The interoperability gate installs the exact published `@sentropic/h2a` package
with registry integrity from `tests/interop-gate/h2a-client/package-lock.json`
and disables lifecycle scripts. It checks 20 cases against the candidate.
The tap records both directions without rewriting authentication, catalogue
rows, identifiers or deadlines. Separate probes inject a kill, an expiry notice
and a ping on live links to check the workstation's response.

The expected failure list in `tests/interop-gate/expected-failures.json` is empty.
Strict mode (`INTEROP_STRICT=1`) is the default. Every case must pass exactly once.
One expiry case delays client timers by one second so the broker notice arrives
first. The other uses the workstation's normal timers.

A suite that reads files above this package lives in `tests/repository` under the
`.repo-test.ts` suffix, so no installation topology selects it.

## Dependencies

- `tests/image-contract.test.ts` requires exact pins that match registry entries in
  the package lock. `@sentropic/cluster-mesh` therefore stays on the published
  0.30.18 until 0.38.0 is published. The Remote manifest pins the required
  mesh candidate in `config.clusterMeshCandidate`. Registry gates compile
  `#cluster-mesh/trunk` from that sibling under the source condition.
  Packed checks and the runtime image verify the archive version and use
  its public `@sentropic/cluster-mesh/trunk` export.
- 0.30.18 has no `./hono/upgrade-bridge` export. Sources import it as
  `#cluster-mesh/upgrade-bridge`: the default target is the package export, and the
  `cluster-mesh-sources` condition, set by the registry gates only, selects the
  workspace sources. The condition and `src/server/upgrade-bridge.d.ts` go away with
  the 0.38.0 registry pin.
- `@sentropic/contracts` is a peer dependency: the mesh and Remote must share one
  copy, because its identifiers are nominal types.
- `make -f packages/remote/Makefile lock-remote` is the only way to author the
  package lock and the lock of the h2a client. It is refused in CI.

## Not relocated

The `sentropic-apps` `Makefile`, `package.json` and `package-lock.json` are replaced
by this package's wiring.

## Deployment

[`deploy/README.md`](deploy/README.md) is the deploy contract. The platform request
and the rollback runbook are linked from it.
