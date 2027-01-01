import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire, findPackageJSON } from 'node:module';
import { fileURLToPath } from 'node:url';
import { relative, resolve } from 'node:path';
import { build } from 'esbuild';
import { assertNoInlineStyle, xtermCsp } from './src/ui/terminal/xterm-csp.mjs';

const app = fileURLToPath(new URL('./', import.meta.url));
const distUi = new URL('./dist/ui/', import.meta.url);
const distAssets = new URL('./dist/ui/assets/', import.meta.url);
const assetDir = fileURLToPath(distAssets);
const assetUrls = new Map();
const require = createRequire(import.meta.url);

const pagePackage = findPackageJSON('@sentropic/chat-ui', import.meta.url);
if (!pagePackage) throw new Error('Missing chat-ui page candidate');
const candidate = JSON.parse(await readFile(pagePackage, 'utf8'));
if (candidate.name !== '@sentropic/chat-ui' || candidate.version !== require('./package.json').config.chatUiCandidate) {
  throw new Error('Unexpected chat-ui page candidate');
}

let stagingSeq = 0;
async function writeAtomic(dest, content) {
  const destPath = dest instanceof URL ? fileURLToPath(dest) : dest;
  const stagingPath = `${destPath}.stage-${process.pid}-${++stagingSeq}`;
  await writeFile(stagingPath, content);
  await rename(stagingPath, destPath);
  // Only this build's outputs count, even when dist contains older files.
  if (destPath.startsWith(assetDir)) {
    const path = '/assets/' + destPath.slice(assetDir.length);
    const version = createHash('sha256').update(content).digest('hex').slice(0, 16);
    assetUrls.set(path, path + '?v=' + version);
  }
}

async function writePage(source, target) {
  const template = await readFile(new URL('./src/ui/' + source, import.meta.url), 'utf8');
  const html = template.replace(/\/assets\/[\w.-]+(?=["'])/gu, path => assetUrls.get(path) ?? path);
  for (const [url] of html.matchAll(/\/assets\/[^"'\s<>]*/gu)) {
    if (assetUrls.get(url.split('?')[0]) !== url) {
      throw new Error(`${source}: missing or unversioned build output ${url}`);
    }
  }
  await writeAtomic(new URL(target, distUi), html);
}

await mkdir(distUi, { recursive: true });
await mkdir(distAssets, { recursive: true });
await rm(new URL('remote.css', distAssets), { force: true });
await rm(new URL('app.css', distAssets), { force: true });
// The legacy outcome return page was removed from the bundle: never ship stale artifacts.
await rm(new URL('./dist/ui/step-up-return.html', import.meta.url), { force: true });
await rm(new URL('./dist/ui/assets/step-up-return.js', import.meta.url), { force: true });
await mkdir(new URL('./dist/ui/auth/step-up/', import.meta.url), { recursive: true });
const { compile, compileModule, VERSION } = require('svelte/compiler');
const styles = new Map();
const system = '@sentropic/pane-design-system-svelte';
const runtime = require.resolve('svelte/package.json');
if (VERSION !== '5.55.7' || require(runtime).version !== VERSION) {
  throw new Error('Review the Svelte property exclusion before changing Svelte');
}
const client = {
  name: 'svelte',
  setup(host) {
    // Siblings live outside Remote in the image. Always use Remote's client runtime and icons.
    const resolved = new Map();
    host.onResolve({ filter: /^(svelte|@lucide\/svelte)(\/|$)/ }, async ({ path, kind, pluginData }) => {
      if (pluginData === 'local') return;
      const key = kind + ':' + path;
      if (!resolved.has(key)) resolved.set(key, host.resolve(path, { kind, resolveDir: app, pluginData: 'local' }));
      const { path: file, errors, sideEffects } = await resolved.get(key);
      return { path: file, errors, sideEffects };
    });
    host.onResolve({ filter: /^esm-env$/ }, () => ({ path: 'esm-env', namespace: 'constants', sideEffects: false }));
    host.onLoad({ filter: /.*/, namespace: 'constants' }, () => ({ contents: 'export const BROWSER = true, DEV = false, NODE = false;' }));
    host.onLoad({ filter: /\.svelte$/ }, async ({ path }) => {
      const source = await readFile(path, 'utf8');
      // Packaged scripts are JS, but Svelte template expressions can still contain type assertions.
      const markup = path.includes('/pane-design-system-svelte/') || path.includes('/@sentropic/chat-ui/dist/pane/')
        ? source.replace(/<script( module)?>/gu, '<script$1 lang="ts">') : source;
      const { js, css } = compile(markup, {
        filename: relative(app, path), generate: 'client', fragments: 'tree', css: 'external',
      });
      if (css?.code) styles.set(relative(app, path), css.code);
      return { contents: js.code };
    });
    host.onLoad({ filter: /\.svelte\.js$/ }, async ({ path }) => ({
      contents: compileModule(await readFile(path, 'utf8'), { filename: relative(app, path), generate: 'client' }).js.code,
    }));
  },
};
const options = {
  absWorkingDir: app, bundle: true, format: 'esm', platform: 'browser', target: 'es2022',
  preserveSymlinks: true, minifySyntax: true, conditions: ['svelte', 'browser', 'production'],
  alias: { '@sentropic/design-system-svelte': system,
    // The choice and the engine of this commit, as for the shared header.
    '@sentropic/cluster-mesh/ui/speech': '../cluster-mesh/ui/speech.ts',
    '@sentropic/llm-mesh/speech/voice': '../llm-mesh/src/speech/voice.ts' }, plugins: [client, xtermCsp],
};
if (process.argv.includes('--test-shell')) {
  // Node strips TypeScript but cannot compile Svelte. Exercise the same component graph in DOM tests.
  await build({ ...options, entryPoints: ['src/ui/shell/mount.ts'], outfile: 'dist/shell-test.js' });
  process.exit(0);
}
const result = await build({
  ...options,
  entryPoints: {
    app: 'src/ui/shell/app.ts',
    login: 'src/ui/login/login.ts',
    'step-up-popup': 'src/ui/step-up/popup.ts',
    'step-up-done': 'src/ui/step-up/done.ts',
  },
  outdir: 'dist/ui/assets',
  metafile: true,
  write: false,
});
// Count only modules surviving tree shaking, including transitive imports from Elements.
const pageInputs = Object.entries(result.metafile.outputs['dist/ui/assets/app.js'].inputs)
  .filter(([, input]) => input.bytesInOutput > 0).map(([file]) => file);
const runtimes = pageInputs.filter(file => file.endsWith('/svelte/src/internal/client/runtime.js'));
const systems = new Set(pageInputs.flatMap(file =>
  resolve(app, file).match(/^.*\/node_modules\/@sentropic\/(?:pane-)?design-system-svelte(?=\/)/u)?.[0] ?? []));
const panes = pageInputs.filter(file => file.endsWith('/chat-ui/dist/pane/PortfolioPane.svelte'));
if (runtimes.length !== 1 || systems.size !== 1 || panes.length !== 1 ||
    pageInputs.some(file => file.endsWith('/chat-ui/dist/pane/pane.js'))) {
  throw new Error('Expected one client, one source pane and no additional Svelte design system: ' +
    [...runtimes, ...systems, ...panes].join(', '));
}
// Include package-level CSS imports (notably icon rules) in the same fingerprinted stylesheet.
const css = [
  result.outputFiles.find(file => file.path.endsWith('/app.css'))?.text ?? '',
  ...pageInputs.filter(path => styles.has(path)).map(path => styles.get(path)),
].join('\n');
for (const file of result.outputFiles) assertNoInlineStyle(file.text);
await Promise.all([
  ...[0, 1, 2, 3, 4].map(async index => {
    const file = 'tool-' + index + '.svg';
    await writeAtomic(new URL(file, distAssets), await readFile(new URL('./src/ui/catalogue/marks/' + file, import.meta.url)));
  }),
  // The published stylesheet is framework-neutral; no React code enters the bundle.
  writeAtomic(new URL('SENT-logo-squared.svg', distAssets), await readFile(new URL('./src/ui/shell/SENT-logo-squared.svg', import.meta.url))),
  writeAtomic(new URL('design-system.css', distAssets), [
    await readFile(require.resolve('@sentropic/design-system-react/styles.css'), 'utf8'),
    (await readFile(new URL('../site-header/src/bar.css', import.meta.url), 'utf8'))
      .replace('/inter-latin-wght-normal.woff2', '/assets/inter.woff2'),
    await readFile(new URL('./src/ui/shell/header.css', import.meta.url), 'utf8'),
  ].join('\n')),
  writeAtomic(new URL('entropic.css', distAssets), await readFile(require.resolve('@sentropic/design-system-themes/css/entropic.css'))),
  writeAtomic(new URL('login.css', distAssets), await readFile(require.resolve('@sentropic/design-system-elements/login.css'))),
  writeAtomic(new URL('inter-license.txt', distAssets), await readFile(require.resolve('@fontsource-variable/inter/LICENSE'))),
  writeAtomic(new URL('inter.woff2', distAssets), await readFile(require.resolve('@fontsource-variable/inter/files/inter-latin-wght-normal.woff2'))),
  ...result.outputFiles.filter(file => !file.path.endsWith('/app.css')).map(file =>
    writeAtomic(file.path, file.path.endsWith('/app.js') ? `/*! Compiled with Svelte ${VERSION} */\n${file.text}` : file.contents)),
  writeAtomic(new URL('chat-code.css', distAssets), await readFile(new URL('./src/ui/chat/code.css', import.meta.url))),
  writeAtomic(new URL('pane.css', distAssets), css),
  writeAtomic(new URL('base.css', distAssets), await readFile(new URL('./src/ui/shell/base.css', import.meta.url))),
  writeAtomic(new URL('./dist/ui/assets/xterm.css', import.meta.url), await readFile(require.resolve('@xterm/xterm/css/xterm.css'))),
]);
const installFiles = ['manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'icon-512-maskable.png', 'apple-touch-icon.png'];
await Promise.all(installFiles.map(async file =>
  writeAtomic(new URL(file, distAssets), await readFile(new URL('./src/ui/shell/' + file, import.meta.url)))));
await Promise.all([
  writePage('shell/index.html', 'index.html'),
  writePage('step-up/blank.html', 'auth/step-up/blank.html'),
  writePage('step-up/done.html', 'auth/step-up/done.html'),
]);
