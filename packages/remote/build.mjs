import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { assertNoInlineStyle, xtermCsp } from './src/ui/terminal/xterm-csp.mjs';

const app = fileURLToPath(new URL('./', import.meta.url));
const distUi = new URL('./dist/ui/', import.meta.url);
const distAssets = new URL('./dist/ui/assets/', import.meta.url);
const require = createRequire(import.meta.url);

let stagingSeq = 0;
async function writeAtomic(dest, content) {
  const destPath = dest instanceof URL ? fileURLToPath(dest) : dest;
  const stagingPath = `${destPath}.stage-${process.pid}-${++stagingSeq}`;
  await writeFile(stagingPath, content);
  await rename(stagingPath, destPath);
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
  write: false,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  plugins: [xtermCsp],
});
for (const file of result.outputFiles) assertNoInlineStyle(file.text);
await Promise.all([
  // The published stylesheet is framework-neutral; no React code enters the bundle.
  writeAtomic(new URL('SENT-logo-squared.svg', distAssets), await readFile(new URL('./src/ui/shell/SENT-logo-squared.svg', import.meta.url))),
  writeAtomic(new URL('design-system.css', distAssets), await readFile(require.resolve('@sentropic/design-system-react/styles.css'))),
  writeAtomic(new URL('entropic.css', distAssets), await readFile(require.resolve('@sentropic/design-system-themes/css/entropic.css'))),
  writeAtomic(new URL('login.css', distAssets), await readFile(require.resolve('@sentropic/design-system-elements/login.css'))),
  writeAtomic(new URL('inter-license.txt', distAssets), await readFile(require.resolve('@fontsource-variable/inter/LICENSE'))),
  writeAtomic(new URL('inter.woff2', distAssets), await readFile(require.resolve('@fontsource-variable/inter/files/inter-latin-wght-normal.woff2'))),
  ...result.outputFiles.map((file) => writeAtomic(file.path, file.contents)),
  writeAtomic(new URL('./dist/ui/index.html', import.meta.url), await readFile(new URL('./src/ui/shell/index.html', import.meta.url))),
  writeAtomic(new URL('./dist/ui/auth/step-up/blank.html', import.meta.url), await readFile(new URL('./src/ui/step-up/blank.html', import.meta.url))),
  writeAtomic(new URL('./dist/ui/auth/step-up/done.html', import.meta.url), await readFile(new URL('./src/ui/step-up/done.html', import.meta.url))),
  // The page, then the two elements it draws until the design system publishes them.
  writeAtomic(new URL('chat-code.css', distAssets), Buffer.concat([
    await readFile(new URL('./src/ui/chat/code.css', import.meta.url)), await readFile(new URL('./src/ui/ds/elements.css', import.meta.url)),
  ])),
  writeAtomic(new URL('base.css', distAssets), await readFile(new URL('./src/ui/shell/base.css', import.meta.url))),
  writeAtomic(new URL('./dist/ui/assets/xterm.css', import.meta.url), await readFile(require.resolve('@xterm/xterm/css/xterm.css'))),
]);
