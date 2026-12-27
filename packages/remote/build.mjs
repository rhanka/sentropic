import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire, findPackageJSON } from 'node:module';
import { fileURLToPath } from 'node:url';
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
// The legacy outcome return page was removed from the bundle: never ship stale artifacts.
await rm(new URL('./dist/ui/step-up-return.html', import.meta.url), { force: true });
await rm(new URL('./dist/ui/assets/step-up-return.js', import.meta.url), { force: true });
await mkdir(new URL('./dist/ui/auth/step-up/', import.meta.url), { recursive: true });
const result = await build({
  absWorkingDir: app,
  entryPoints: {
    app: 'src/ui/shell/app.ts',
    login: 'src/ui/login/login.ts',
    'step-up-popup': 'src/ui/step-up/popup.ts',
    'step-up-done': 'src/ui/step-up/done.ts',
  },
  outdir: 'dist/ui/assets',
  bundle: true,
  metafile: true,
  write: false,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  plugins: [xtermCsp],
});
// The pinned pane already embeds the design system checked by build-pane.mjs.
// Count only modules surviving tree shaking, including transitive imports from Elements.
const pageInputs = Object.entries(result.metafile.outputs['dist/ui/assets/app.js'].inputs)
  .filter(([, input]) => input.bytesInOutput > 0).map(([file]) => file);
const panes = pageInputs.filter(file => file.endsWith('/chat-ui/dist/pane/pane.js'));
const extra = pageInputs.filter(file => /\/@sentropic\/(?:pane-)?design-system-svelte\//u.test(file));
if (panes.length !== 1 || extra.length) {
  throw new Error('Expected one packed pane and no additional Svelte design system: ' + [...panes, ...extra].join(', '));
}
console.log('Page design system via', panes[0], 'additional modules:', extra.length);
for (const file of result.outputFiles) assertNoInlineStyle(file.text);
await Promise.all([
  // The published stylesheet is framework-neutral; no React code enters the bundle.
  writeAtomic(new URL('SENT-logo-squared.svg', distAssets), await readFile(new URL('./src/ui/shell/SENT-logo-squared.svg', import.meta.url))),
  writeAtomic(new URL('design-system.css', distAssets), [
    await readFile(require.resolve('@sentropic/design-system-react/styles.css'), 'utf8'),
    await readFile(new URL('../site-header/src/phone-menu.css', import.meta.url), 'utf8'),
    await readFile(new URL('./src/ui/shell/header.css', import.meta.url), 'utf8'),
  ].join('\n')),
  writeAtomic(new URL('entropic.css', distAssets), await readFile(require.resolve('@sentropic/design-system-themes/css/entropic.css'))),
  writeAtomic(new URL('login.css', distAssets), await readFile(require.resolve('@sentropic/design-system-elements/login.css'))),
  writeAtomic(new URL('inter-license.txt', distAssets), await readFile(require.resolve('@fontsource-variable/inter/LICENSE'))),
  writeAtomic(new URL('inter.woff2', distAssets), await readFile(require.resolve('@fontsource-variable/inter/files/inter-latin-wght-normal.woff2'))),
  ...result.outputFiles.map((file) => writeAtomic(file.path, file.contents)),
  writeAtomic(new URL('chat-code.css', distAssets), await readFile(new URL('./src/ui/chat/code.css', import.meta.url))),
  writeAtomic(new URL('pane.css', distAssets), await readFile(require.resolve('@sentropic/chat-ui/pane.css'))),
  writeAtomic(new URL('base.css', distAssets), await readFile(new URL('./src/ui/shell/base.css', import.meta.url))),
  writeAtomic(new URL('./dist/ui/assets/xterm.css', import.meta.url), await readFile(require.resolve('@xterm/xterm/css/xterm.css'))),
]);
await Promise.all([
  writePage('shell/index.html', 'index.html'),
  writePage('step-up/blank.html', 'auth/step-up/blank.html'),
  writePage('step-up/done.html', 'auth/step-up/done.html'),
]);
