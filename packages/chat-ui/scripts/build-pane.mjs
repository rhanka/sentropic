// Compiles the pane and all it needs into one module and one stylesheet, for a page without Svelte:
//   node build-pane.mjs <node_modules> <design-system-svelte directory> <out directory>
// `fragments: 'tree'` builds the templates with DOM calls: no markup is parsed.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire, SourceMap } from 'node:module';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const [modules, designSystem, out] = process.argv.slice(2);
const root = fileURLToPath(new URL('../', import.meta.url));
const tools = createRequire(join(resolve(modules), 'index.js'));
const { build } = tools('esbuild');
const { compile, compileModule, VERSION } = tools('svelte/compiler');

const runtime = resolve(modules, 'svelte');
const version = async (path) => JSON.parse(await readFile(join(path, 'package.json'), 'utf8')).version;
if (VERSION !== '5.55.7' || await version(runtime) !== VERSION) {
  throw new Error('Review the Svelte 5.55.7 property exclusion before changing Svelte');
}

const sheets = new Map();
const name = (path) => (path.startsWith(root) ? relative(root, path) : path.replace(/^.*\/node_modules\//u, ''));
const svelte = {
  name: 'svelte',
  setup(host) {
    // One Svelte and one icon set, those of the given directory: a second runtime would not see the first one's state.
    host.onResolve({ filter: /^(svelte|@lucide\/svelte)(\/|$)/ }, ({ path, kind, pluginData }) =>
      pluginData === 'single' ? undefined : host.resolve(path, { kind, resolveDir: resolve(modules, '..'), pluginData: 'single' }));
    // The same constants as the package, in a form that esbuild folds: the development code leaves the bundle.
    host.onResolve({ filter: /^esm-env$/ }, () => ({ path: 'esm-env', namespace: 'constants', sideEffects: false }));
    host.onLoad({ filter: /.*/, namespace: 'constants' }, () => ({ contents: 'export const BROWSER = true, DEV = false, NODE = false;' }));
    host.onLoad({ filter: /\.svelte$/ }, async ({ path }) => {
      // The packaged DS scripts are JavaScript but its template can contain TS assertions.
      const source = await readFile(path, 'utf8');
      const markup = path.startsWith(resolve(designSystem) + '/')
        ? source.replace(/<script( module)?>/gu, '<script$1 lang="ts">') : source;
      const { js, css, warnings } = compile(markup, {
        filename: name(path), generate: 'client', css: 'external', fragments: 'tree', dev: false,
      });
      if (css?.code) sheets.set(path, css.code);
      for (const warning of path.startsWith(root) ? warnings : []) console.warn(`${name(path)}: ${warning.code}`);
      return { contents: js.code, loader: 'js' };
    });
    host.onLoad({ filter: /\.svelte\.js$/ }, async ({ path }) => ({
      contents: compileModule(await readFile(path, 'utf8'), { filename: name(path), generate: 'client', dev: false }).js.code,
      loader: 'js',
    }));
  },
};

const result = await build({
  absWorkingDir: root, entryPoints: { index: 'src/pane/index.ts' }, outdir: resolve(out), bundle: true, write: false, metafile: true, sourcemap: 'external',
  format: 'esm', platform: 'browser', target: 'es2022', conditions: ['svelte', 'browser', 'production'],
  mainFields: ['svelte', 'browser', 'module', 'main'], nodePaths: [resolve(modules)],
  alias: { '@sentropic/design-system-svelte': resolve(designSystem) }, plugins: [svelte], legalComments: 'inline', minifySyntax: true,
});
const js = result.outputFiles.find(file => file.path.endsWith('/index.js'));
const map = new SourceMap(JSON.parse(result.outputFiles.find(file => file.path.endsWith('/index.js.map')).text));
// Check the code that survived tree shaking and trace the string back to the reviewed Svelte source.
const refusal = /(?<![\w$.])([\w$]+) !== "innerHTML" && \1 !== "textContent" && \1 !== "innerText" && setters\.push\(\1\)/u;
const occurrences = js.text.match(/\binnerHTML\b/gu);
if (occurrences?.length !== 1 || !refusal.test(js.text)) throw new Error('Unexpected HTML access in the pane');
const prefix = js.text.slice(0, js.text.indexOf('innerHTML')).split('\n');
const { originalSource } = map.findEntry(prefix.length - 1, prefix.at(-1).length);
if (!originalSource || resolve(out, originalSource) !== join(runtime, 'src/internal/client/dom/elements/attributes.js')) {
  throw new Error('Unexpected source of the Svelte property exclusion: ' + originalSource);
}
const output = Object.entries(result.metafile.outputs).find(([file]) => file.endsWith('/index.js'))[1];
const runtimes = Object.keys(output.inputs).filter((path) => path.endsWith('/svelte/src/internal/client/runtime.js'));
if (runtimes.length !== 1) throw new Error(`the pane needs one Svelte runtime, found ${runtimes.length}: ${runtimes.join(', ')}`);
const used = Object.entries(output.inputs).filter(([, { bytesInOutput }]) => bytesInOutput > 0).map(([path]) => resolve(root, path));
const roots = new Set(used.flatMap(path => path.match(/^.*\/node_modules\/@sentropic\/(?:pane-)?design-system-svelte(?=\/)/u)?.[0] ?? []));
const ds = JSON.parse(await readFile(join(designSystem, 'package.json'), 'utf8'));
// The standalone build uses Remote's exact dependency pin. Candidate qualification
// supplies a verified archive and a matching manifest in the isolated build tree.
const remote = JSON.parse(await readFile(join(root, '../remote/package.json'), 'utf8'));
const pin = remote.dependencies?.['@sentropic/pane-design-system-svelte'] ??
  remote.devDependencies?.['@sentropic/pane-design-system-svelte'];
const expected = /^npm:@sentropic\/design-system-svelte@(\d+\.\d+\.\d+)$/u.exec(pin)?.[1];
if (!expected || roots.size !== 1 || !roots.has(resolve(designSystem)) ||
    ds.name !== '@sentropic/design-system-svelte' || ds.version !== expected) {
  throw new Error(`Expected one pinned design-system-svelte (${pin}) in the pane, found ${ds.version} at ${[...roots].join(', ')}`);
}
console.log('Pane design system:', ...roots, ds.version);
const styled = used.filter((path) => sheets.has(path));
await mkdir(out, { recursive: true });
// A legal comment follows the code into the bundle of the page: its tests read there the version really compiled.
await writeFile(join(out, 'pane.js'), `/*! Compiled with Svelte ${VERSION} */\n${js.text}`);
await writeFile(join(out, 'pane.css'), styled.map((path) => `/* ${name(path)} */\n${sheets.get(path)}`).join('\n'));
console.log(JSON.stringify({
  svelte: VERSION, designSystem: await version(resolve(designSystem)), lucide: await version(join(resolve(modules), '@lucide/svelte')),
  modules: used.length, sheets: styled.map(name),
}, null, 1));
