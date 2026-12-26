import { copyFile, readFile } from 'node:fs/promises';
import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { compile } from 'svelte/compiler';

const app = fileURLToPath(new URL('../../', import.meta.url));
const styles = new Map();

const { metafile } = await build({
  absWorkingDir: app,
  entryPoints: { shell: 'shell/svelte/src/main.ts' },
  outdir: 'dist',
  bundle: true,
  format: 'esm',
  target: 'es2022',
  preserveSymlinks: true,
  metafile: true,
  plugins: [{
    name: 'svelte',
    setup(builder) {
      builder.onLoad({ filter: /\.svelte$/ }, async ({ path }) => {
        let source = await readFile(path, 'utf8');
        if (path.endsWith('/@sentropic/design-system-svelte/dist/ThemeProvider.svelte')) {
          // Keep the provider's theme scope. The pinned theme's published CSS is in shell.css.
          const runtimeStyles = /  let css = \$derived\([^\n]+\);\r?\n<\/script>\s*<svelte:head>[\s\S]*?<\/svelte:head>/;
          if (!runtimeStyles.test(source)) throw new Error('Recheck ThemeProvider stylesheet handling after updating the design system.');
          source = source.replace(runtimeStyles, '</script>').replace('compileTheme, ', '');
        }
        if (path.endsWith('/@sentropic/design-system-svelte/dist/Combobox.svelte')) {
          // The pinned component only supports local substring filtering and plain labels.
          const adaptations = [
            ['    options,', '    filterOptions = true,\n    optionContent,\n    options,'],
            ['if (!q) return options;', 'if (!filterOptions || !q) return options;'],
            ['onmousedown={(e) => {\n              e.preventDefault();\n              selectOption(option);\n            }}',
              'onmousedown={(event) => event.preventDefault()} onclick={() => selectOption(option)}'],
            ['            {option.label}', '            {#if optionContent}{@render optionContent(option)}{:else}{option.label}{/if}'],
          ];
          for (const [before, after] of adaptations) {
            if (!source.includes(before)) throw new Error('Recheck directory Combobox support after updating the design system.');
            source = source.replace(before, after);
          }
        }
        if (path.endsWith('/@sentropic/design-system-svelte/dist/Modal.svelte')) {
          // Let controls such as the Combobox dismiss their popup first on Escape.
          const keydown = 'if (!open) return;\n    if (event.key === "Escape")';
          if (!source.includes(keydown)) throw new Error('Recheck nested popups after updating the design system.');
          source = source.replace(keydown, keydown.replace('!open', '!open || event.defaultPrevented'));
        }
        const { js, css, warnings } = compile(source, { filename: path, generate: 'client', css: 'external' });
        if (css) styles.set(relative(app, path), css.code);
        return { contents: js.code, warnings: warnings.map((warning) => ({ text: warning.message })) };
      });
    },
  }],
});
for (const asset of ['SENT-logo-squared.svg', 'favicon.ico']) {
  await copyFile(new URL('./assets/' + asset, import.meta.url), new URL('../../dist/' + asset, import.meta.url));
}

// Emit scoped CSS only for components retained in the JS bundle.
const componentImports = Object.keys(metafile.outputs['dist/shell.js'].inputs)
  .filter((path) => styles.has(path))
  .map((path) => `@import ${JSON.stringify('svelte-css:' + path)};`);
await build({
  absWorkingDir: app,
  stdin: {
    contents: [...componentImports, '@import "./shell/svelte/src/style.css";'].join('\n'),
    loader: 'css',
    resolveDir: app,
  },
  outfile: 'dist/shell.css',
  bundle: true,
  plugins: [{
    name: 'svelte-css',
    setup(builder) {
      builder.onResolve({ filter: /^svelte-css:/ }, ({ path }) => ({
        path: path.slice('svelte-css:'.length),
        namespace: 'svelte-css',
      }));
      builder.onLoad({ filter: /.*/, namespace: 'svelte-css' }, ({ path }) => ({
        contents: styles.get(path),
        loader: 'css',
      }));
    },
  }],
});
