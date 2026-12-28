# @sentropic/pages

Sentropic Pages provides publication, the reader shell, and artifacts v1
serving. The live implementation was ported from `sentropic-apps/apps/pages`
at commit `49261f0795650ab9303ccb3d39e6138e052d4283`, recorded in `LIVE_SOURCE`.
`packages/pages` is the single source for Pages going forward. The local joint image
builds it with its standalone lock and records the port commit in the
`ca.sent-tech.pages.live-source` image label.

CI checks the Pages and Joint code without building or publishing a product
image. No new fix for Pages or Remote can be published until the generic
cluster-mesh image exists. Production keeps its current digest.

## Layout

- `core/src/` defines shared ports and profile contracts.
- `server/` serves Pages and contains the adapters, comments integration, and
  artifacts v1 migrations.
- `shell/svelte/` contains the browser shell, its HTTP host, and the standalone entry point.
- `tests/` contains the Node.js, PostgreSQL, and browser suites.
- `deploy/` contains this repository's deployment reference and the
  `unservable-releases.sql` preflight used by the reader database suite.

The active preproduction and production installation manifests, Remote routing,
and database move runbook stay in `sentropic-apps` until the deployment switch.
Production uses `PAGES_ARTIFACTS=on` and `PAGES_COMMENTS=on`. The standalone
image smoke scripts remain tied to the upstream deployment image and its
container layout. Local image tests live in `apps/joint/tests/image/`.
The upstream manifest suites and their fixtures require the upstream render
target (`PAGES_RENDERED_MANIFESTS`) and host YAML tooling.

## Scripts

- Build the shell with `make build-pages ENV=<env>`.
- Typecheck with `make typecheck-pages ENV=<env>`.
- Run the local suite with `make test-pages ENV=test-<slug>`. PostgreSQL suites require `DATABASE_URL`.
- Run the full Pages suite against disposable PostgreSQL with
  `make -f packages/pages/Makefile test-pages-db ENV=test-<slug>`.
- Run the standalone entry point with `node shell/svelte/serve.ts` and its runtime environment.

Container targets install from the standalone Pages lock in scratch copies.
