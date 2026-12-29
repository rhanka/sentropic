# nginx private-files pattern (contract private-files/1)

The application answers a file request either with its own complete answer
(no `X-Accel-Redirect`, passed unchanged — including every HEAD), or with a
yes: status 200, empty body, `X-Accel-Redirect: @private_file_1`, a 60-second
signed path+query in `X-Object`, the 64-hex account in `X-Object-Account`,
and the visitor headers (`Content-Type`, `Cache-Control`, CSP required;
disposition, Vary, frame/CORP/permissions, Accept-Ranges when present).
HTML additionally requires `X-Object-Find`/`X-Object-Replace` and forbids
`X-Object-Range`; other types forbid Find/Replace. Full text: DESIGN.md
section 3 of the lot-0 brief; vectors: `contract-vectors.json`.

Files: `nginx.conf` + `private-files.conf` are the generic pattern (one
added guard: a yes refused unless the app status is exactly 200);
`installation.conf` is per-installation (DNS, CA file, store host, socket,
ports). The store host must equal the host the app signs for.

Header bytes: HTTP header values carry latin1 bytes in node. An app sending
UTF-8 Find/Replace text refolds it (utf8 bytes seen as latin1) so nginx
inserts the original UTF-8 bytes; the bench app does this and T7 proves it.

Bench (lot 0, proof before any server change):

    make -f packages/artifacts/nginx/bench.mk test-private-files ENV=test-ci-private-files

Pinned images only: `ghcr.io/rhanka/base/web` (nginx), node-dev (app,
store double, tests), Chainguard MinIO. Tests T1–T10 are in `bench/`
(`run.sh` orchestrates: T1 config load, T10 graceful stop; `files.test.mjs`
T2–T4; `contract.test.mjs` T5–T6; `pages.test.mjs` T7 in Chromium via
Playwright 1.60.0, the version pinned in `e2e/package-lock.json`;
`limits-logs.test.mjs` T8–T9). The bench app seeds MinIO itself; the store
double (`bench/store.mjs`) takes MinIO's DNS name for what MinIO cannot do
(redirects, error codes, cut/slow/wrong-size transfers, bad certificate).
Bench simplifications vs production: Find is computed by `bench/pages-lib.mjs`
for pages with an explicit head start tag (parse5-grade choice is the
production insertion lot, not this pattern), and the store double does not
verify signatures (MinIO phase does).
