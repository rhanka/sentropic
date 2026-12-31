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

## Header and language for published pages

Place this declaration in your HTML `<head>` to start with a detached Pages header.

```html
<meta name="pages-header" content="detached">
```

Omit the declaration to use the standard header default. Readers can pin or
detach the header through Pages. Their saved choice for the page takes
precedence. Pages can show the header when it needs to present a consent
prompt or an error. The reader's page-only view keeps its own header behavior.

Pages posts `{ type: 'pages.locale.v1', locale: 'fr' | 'en' }` to the published
frame when it loads and when the reader changes the language in the header.
Support is optional. To adopt the Pages language, listen for the message and
apply it to your page's text and document language. To offer a switch inside
your page, send the same two fields to Pages when the reader uses that switch.

```js
const shellOrigin = 'https://pages.sent-tech.ca';
const type = 'pages.locale.v1';

window.addEventListener('message', (event) => {
  if (!event.isTrusted || event.source !== window.parent ||
      event.origin !== shellOrigin || event.ports.length) return;
  const data = event.data;
  if (!data || typeof data !== 'object' || Array.isArray(data) ||
      Object.keys(data).length !== 2 || data.type !== type ||
      (data.locale !== 'fr' && data.locale !== 'en')) return;
  renderLanguage(data.locale);
});

function onReaderLanguageChoice(locale) {
  if (locale !== 'fr' && locale !== 'en') return;
  renderLanguage(locale);
  if (window.parent !== window) window.parent.postMessage({ type, locale }, shellOrigin);
}
```

Use the exact origin of your Pages shell and replace `renderLanguage` with
your rendering function. Only call `onReaderLanguageChoice` from your own
language control, so applying a message from Pages produces no reply.
Pages limits the message rate and keeps the selected language in this browser.
