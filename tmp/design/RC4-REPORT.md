# RC4 report — Remote production delivery material (R2 track RC4)

Branch `feat/remote-r2-rc4`, rebased onto `origin/feat/remote-r1-mesh`
(`cc20bd3`) before the final push. Deploy contract for stp-apps:
`tmp/design/RC4-DEPLOY-CONTRACT.md`.

## Commits

| Commit | Subject |
| --- | --- |
| `ef759d0` | docs(remote): RC4 deploy contract for stp-apps (Remote-alone) |
| `0c2c5e4` | feat(remote): RC4 deploy material, migration Job and restored contract suites |
| `b830cb1` | fix(remote): multi-stage image on rhanka base node runtime |

Rebase resolutions: `packages/remote/package.json`, `package-lock.json` and
the root `package-lock.json` take the upstream R1 versions (workspace
registration `efb1c92`, standalone lock `4be4eab`: `@sentropic/auth-hono`
0.19.2 plus cluster-mesh/events deps). `packages/remote/Makefile` merges the
upstream R1 gates (`build-remote`, `typecheck-remote`, `lint-remote`,
`test-remote`, `test-remote-workspace`, `test-remote-packed`,
`check-remote-env`) with the RC4 block below; the upstream `test-remote`
keeps its name and semantics.

## Material brought over (from sentropic-apps `origin/main`)

- `packages/remote/deploy/k8s/**` — base (deployment, service, migration-job,
  both NetworkPolicies, kustomization) and preprod/prod overlays, verbatim
  except `apps/remote/` → `packages/remote/` path pins.
- `packages/remote/deploy/requests/sentropic-remote.md`,
  `ROLLBACK-r4.md`, `TRACEABILITY-r4.md` (the last kept verbatim as the
  sentropic-apps provenance record).
- SQL already identical in `packages/remote/deploy/sql/` (verified by diff;
  the Job applies `step-up-schema.sql` then `audit-schema.sql`).
- `packages/remote/Dockerfile` rebased per the owner ruling on
  `ghcr.io/rhanka/base/node:26@sha256:5b1f222c…`: that base is distroless
  (only `/usr/bin/node`, user 65532, workdir `/app`, no shell/npm), so the
  image is multi-stage — digest-pinned alpine builder runs `npm ci` from the
  standalone lock, only `node_modules`, `src`, `deploy/sql` cross over.
- `packages/remote/Makefile` RC4 targets: `deps` (standalone-lock install
  into `.tmp/remote-tools`, relative symlinks into `node_modules`, lock-stamp
  cache), `render-remote-manifests`, `test-remote-manifests`,
  `test-remote-db`, `test-remote-pipeline`, `test-remote-image`.
- Two exact no-python allowlist invocations for pipeline-test fixtures
  (`scripts/no-python-allowlist.json`); the gate passes with them.

## Excluded suites restored (6)

`manifests`, `migration-job-pg`, `overlay-contract`, `pipeline`,
`role-names`, `workflow-contract`, with their fixtures
(`migration-job-runner.ts`, `role-names.ts`, `fixtures/pipeline/**`,
`fixtures/workflows/**`, plus a vendored `fixtures/lint-repo.mjs`).

Adaptations, all marked in-code: `apps/remote/` → `packages/remote/` path
pins; yaml loader resolves the package-local `node_modules` instead of the
sentropic-apps `~/repo-lint` environment path; the manifests suite's CI
assertion now pins the package-local `test-remote-db` target (monorepo CI
runs no remote DB leg in RC4); the pipeline SCOPE test runs the recipe's
shell semantics directly (nested `make` is unavailable inside the test
container) behind text pins on the upstream-shaped recipe; the
workflow-contract real-workflow tests are replaced by a monorepo `ci.yml`
parse smoke plus a valid gated deploy-workflow fixture, because
sentropic-apps' `ci.yml`/`deploy.yml` contract (SHA-pinned actions,
render-gated prod jobs) does not exist under monorepo conventions.

## Gates (rebased tree, `ENV=test-remote-rc4`, logs in `tmp/design/`)

Every make ran through the fleet-slot wrapper in the background
(`gates-rebased.log`), except the no-python check.

| Gate | Exit | Evidence |
| --- | --- | --- |
| `make -C packages/remote test-remote-manifests` | 0 | 47 tests, 47 pass, 0 fail, 0 skipped (image-contract, overlay-contract x2 source+render, manifests, role-names) |
| `make -C packages/remote test-remote-pipeline` | 0 | 27 tests, 27 pass, 0 fail, 0 skipped |
| `make -C packages/remote test-remote-db` | 0 | Job real script first apply + replay green; witness `# pass 45`, `# fail 0`, `# skipped 0` (TAP reporter; pass total pinned in the Makefile) |
| `make -C packages/remote test-remote-image` | 0 | built `28677a486642`, user 65532, CMD as in contract |
| Restart + rollback rehearsal (`tmp/design/rehearsal.sh`) | 0 | fresh DB Job apply + replay, image boot, `/readyz` 200, `/livez` 200, `/healthz/control` 200 (`pg:true, clockQualified:true`), container restart → probes 200 again, app removed → Job replay still green (`REHEARSAL-OK`) |
| `node scripts/check-no-python.mjs` | 0 | ZERO PYTHON OK (2 allowlisted fixture invocations) |
| R1 non-DB unit sanity (pre-rebase base `4b06a86`) | 0 | 198 tests, 198 pass, 0 skipped (`unit-r1.log`); not re-run after rebase — upstream mesh suites are R1's own gates |
| `make clean DOCKER_COMPOSE="docker compose -f …" ENV=test-remote-rc4` | 0 | passes with the real `$HOME` (the redirected-HOME attempt broke compose plugin discovery, exit 125; retry log `clean-retry.log`) |
| `make clean-node-modules ENV=test-remote-rc4` | 0 | RC4 scratch dirs (`.tmp/remote-*`, `packages/remote/node_modules`) removed |

Fresh and existing PostgreSQL are both exercised: the DB gate applies the
Job script on a fresh database, then replays it against the migrated one
before dropping the script-phase objects; the witness layer then runs the
per-role probes (writer INSERT-only, app latch refusals, maintenance-func
EXECUTE leak checks, neighbor fingerprint, reconciler barrier guard) on
real connections as the non-superuser migration login.

Environment deviation, recorded: this session's `$HOME/.kiri` and `/tmp`
are read-only, so fleet-slot ran with `HOME`/`TMPDIR` redirected into the
clone (`tmp/fleet-home`, `tmp/node-tmp`). The script's disk guard still
applied (56 GB free ≥ 55 GB); slot coordination with other lanes'
real-HOME locks did not. Host Node (Ubuntu 22) lacks TypeScript stripping,
so all Node test legs run in the pinned `node:24-bookworm-slim` container,
per monorepo convention.

## Gaps and open items

- No cluster work, by design: stp-apps applies. Platform receipt items stay
  open in `deploy/requests/sentropic-remote.md`: database placement/labels
  and Job admission alignment, edge IngressRoute + TLS Secrets, IdP
  registrations, and the ServiceAccount object (named `remote` by the
  Deployment but absent from `k8s/base` — platform-provisioned).
- Boot stays fail-closed until the platform confirms
  `REMOTE_UTC_ERROR_BOUND_MS` (1..250) and its synchronization source per
  tier; staged owner/node ids are placeholders. The staged
  `REMOTE_V1_EXPIRES_AT=2026-12-20T00:00:00Z` must be re-issued per deploy
  (the manifests timebox pin fails closed after that date, by design).
- Deployment `runAsUser: 1000` vs base image user 65532: shipped files are
  world-readable and the pod security context wins; the receipt should
  confirm the alignment (also flagged in the deploy contract).
- Rehearsal observations: `/startupz` answered 503 once boot completed
  (startup window passed; readiness/liveness stayed 200), and
  `/healthz/control` reported `"audit":false` while `/readyz` was 200.
- The local rehearsal covers boot/restart and the rollback posture (app
  removed, additive DB objects inert, Job replay green). The full
  `ROLLBACK-r4.md` sequence (IdP client neutralization, DNS, canaries) is
  platform-side and was not executed here.
- Monorepo CI does not yet run `test-remote-db`; wiring it is a follow-up
  outside the RC4 material scope.
