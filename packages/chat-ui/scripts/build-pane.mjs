// Compiles the pane and all it needs into one module and one stylesheet, for a page without Svelte:
//   node build-pane.mjs <node_modules> <design-system-svelte directory> <out directory> [html]
// `fragments: 'tree'` builds the templates with DOM calls: no markup is parsed. `html` is for comparison only.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const [modules, designSystem, out, fragments = 'tree'] = process.argv.slice(2);
const root = fileURLToPath(new URL('../', import.meta.url));
const tools = createRequire(join(resolve(modules), 'index.js'));
const { build, transform } = tools('esbuild');
const { compile, compileModule, VERSION } = tools('svelte/compiler');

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
      const { js, css, warnings } = compile(await readFile(path, 'utf8'), {
        filename: name(path), generate: 'client', css: 'external', fragments, dev: false,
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
  absWorkingDir: root, entryPoints: { index: 'src/pane/index.ts' }, outdir: resolve(out), bundle: true, write: false, metafile: true,
  format: 'esm', platform: 'browser', target: 'es2022', conditions: ['svelte', 'browser', 'production'],
  mainFields: ['svelte', 'browser', 'module', 'main'], nodePaths: [resolve(modules)],
  alias: { '@sentropic/design-system-svelte': resolve(designSystem) }, plugins: [svelte], legalComments: 'inline', minifySyntax: true,
});
const [output] = Object.values(result.metafile.outputs);
const runtimes = Object.keys(output.inputs).filter((path) => path.endsWith('/svelte/src/internal/client/runtime.js'));
if (runtimes.length !== 1) throw new Error(`the pane needs one Svelte runtime, found ${runtimes.length}: ${runtimes.join(', ')}`);
const used = Object.entries(output.inputs).filter(([, { bytesInOutput }]) => bytesInOutput > 0).map(([path]) => resolve(root, path));
const styled = used.filter((path) => sheets.has(path));
await mkdir(out, { recursive: true });
await writeFile(join(out, 'pane.js'), result.outputFiles[0].contents);
await writeFile(join(out, 'pane.css'), styled.map((path) => `/* ${name(path)} */\n${sheets.get(path)}`).join('\n'));
await writeFile(join(out, 'meta.json'), JSON.stringify(result.metafile));
const minified = await transform(result.outputFiles[0].text, { minify: true, format: 'esm', target: 'es2022' });
await writeFile(join(out, 'pane.min.js'), minified.code);
const version = async (path) => JSON.parse(await readFile(join(path, 'package.json'), 'utf8')).version;
console.log(JSON.stringify({
  svelte: VERSION, designSystem: await version(resolve(designSystem)), lucide: await version(join(resolve(modules), '@lucide/svelte')),
  modules: used.length, sheets: styled.map(name),
}, null, 1));
