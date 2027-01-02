import { createHash } from 'node:crypto';
import { copyFile, readFile } from 'node:fs/promises';
import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { compile } from 'svelte/compiler';
import { selectionDigest } from '../../core/src/review/selection-pin.ts';
import { requireTranslated } from './comment-labels.mjs';

const app = fileURLToPath(new URL('../../', import.meta.url));
const threadNumbers = JSON.stringify(fileURLToPath(new URL('./src/reader-thread-numbers.ts', import.meta.url)));
const styles = new Map();
requireTranslated();

const { metafile } = await build({
  absWorkingDir: app,
  entryPoints: { shell: 'shell/svelte/src/main.ts' },
  outdir: 'dist',
  bundle: true,
  format: 'esm',
  target: 'es2022',
  preserveSymlinks: true,
  // esbuild resolves aliases from absWorkingDir. Use Pages' version for the
  // shared header too, even when the workspace hoists an older design system.
  alias: { '@sentropic/design-system-svelte': '@sentropic/design-system-svelte' },
  metafile: true,
  plugins: [{
    name: 'svelte',
    setup(builder) {
      // CommentLayer 0.75.1 has no panel slot. Keep its watch stream and
      // lifecycle callbacks, substituting only the Pages panel.
      builder.onResolve({ filter: /^\.\/ThreadPanel\.svelte$/ }, ({ importer }) => {
        if (importer.endsWith('/@sentropic/design-system-svelte/dist/CommentLayer.svelte')) {
          return { path: fileURLToPath(new URL('./src/selection/Panel.svelte', import.meta.url)) };
        }
      });
      builder.onLoad({ filter: /\.svelte$/ }, async ({ path }) => {
        let source = await readFile(path, 'utf8');
        const capture = path.endsWith('/src/selection/ReviewCapture.svelte');
        const layer = path.endsWith('/@sentropic/design-system-svelte/dist/CommentLayer.svelte');
        if (capture || layer) {
          // Both components must enumerate thread handles in the same order.
          const group = 'groupCommentsIntoThreads(comments)';
          const number = 'threads.findIndex(row => row.threadId === id) + 1';
          const captureImports = 'import { tick, setContext';
          if (!source.includes(group) || (capture && (!source.includes(number) || !source.includes(captureImports)))) {
            throw new Error('Recheck Pages thread numbering after updating the review components.');
          }
          source = source.replace(group, 'groupReaderThreads(comments)');
          if (capture) {
            source = source.replace(captureImports, `import { groupReaderThreads, readerThreadNumber } from ${threadNumbers};\n  ${captureImports}`)
              .replace(number, 'readerThreadNumber(threads.find(row => row.threadId === id))');
          }
        }
        if (path.endsWith('/src/selection/Panel.svelte')) {
          const heading = "$translate('Fil nº ','Thread ')+review.number(active.threadId)";
          if (!source.includes(heading)) throw new Error('Recheck the Pages panel thread heading.');
          source = source.replace(heading, `(review.number(active.threadId) ? ${heading} : $translate('Fil','Thread'))`);
        }
        if (layer) {
          // Keep the published pin, reveal and collision handling. One thread
          // gets one slot, even when two readers selected the same element.
          const adaptations = [
            ['<script>import { tick, untrack }', `<script>import { groupReaderThreads } from ${threadNumbers};
import { getContext } from "svelte";
const pages = getContext("pages-panel");
const formatPinAriaLabel = (pin) => numberedPinAriaLabel(pin.index === undefined
  ? { ...pin, labels: { ...pin.labels, pinLabel: '{count}' } }
  : pin);
import { tick, untrack }`],
            ['formatAnchorLabel, formatPinAriaLabel,', 'formatAnchorLabel, formatPinAriaLabel as numberedPinAriaLabel,'],
            ['index: 0', 'index: pages.number(thread.threadId)'],
            ['resolved.forEach((entry, idx) => {\n\t\tentry.index = idx + 1;\n\t});', ''],
            ['const key = thread.sectionKey ?? thread.threadId;', 'const key = thread.threadId;'],
            ['sectionKey: key,', 'sectionKey: first.thread.sectionKey,'],
            ['index: first.order + 1,', 'index: pages.number(first.thread.threadId),'],
            ['primaryIndex: first.order + 1,', 'primaryIndex: pages.number(first.thread.threadId),'],
            ['index: threads.indexOf(surfaceThread) + 1,', 'index: pages.number(surfaceThread.threadId),'],
            ['layoutPinBox(first.box, totalComments, isCluster, frameSize, framePinSlot)', 'pages.pin(first.box, first.thread.threadId, frameSize)'],
            // Stack back up from the bottom instead of shifting onto the page.
            // The numbered discs are 32px tall, with a 4px active ring.
            ['else spreadPins(rects, frameSize);', 'else stackPins(rects, frameSize, 36, null);'],
            ['height={framePinSlot}', 'height={Math.max(32, framePinSlot)}'],
            ['const isCluster = items.length > 1;\n\t\tconst excerpt = anchorFormatter ? anchorFormatter(first.thread.anchor) : anchorExcerpt(first.thread.anchor, copy);',
              'const isCluster = items.length > 1;\n\t\tconst excerpt = pages.label(first.thread.threadId) ?? (anchorFormatter ? anchorFormatter(first.thread.anchor) : anchorExcerpt(first.thread.anchor, copy));'],
            ['onclick={(event) => handleFrameClusterActivate(pin, event)}',
              'onclick={(event) => { pages.rememberPin(event.currentTarget); handleFrameClusterActivate(pin, event); }}'],
            ['{@const opened = threadsFloat', `{#if pages.highlight(pin.id)}
              <rect class="review-legacy-outline" x={pin.box.left} y={pin.box.top}
                width={pin.box.width} height={pin.box.height} aria-hidden="true"/>
            {/if}
            {@const opened = threadsFloat`],
            ['index={pin.primaryIndex}', `index={pin.primaryIndex}
                onmouseenter={() => pages.hover(pin.id)} onmouseleave={() => pages.hover()}
                onfocus={() => pages.hover(pin.id)} onblur={() => pages.hover()}`],
          ];
          for (const [before, after] of adaptations) {
            if (!source.includes(before)) throw new Error('Recheck the Pages frame pins after updating the design system.');
            source = source.replace(before, after);
          }
        }
        if (path.endsWith('/@sentropic/design-system-svelte/dist/CommentComposer.svelte')) {
          const actions = /(<div class="st-review-composer__actions">)(\s*\{#if onCancel[\s\S]*?\{\/if\})(\s*<Button\s+type="submit"[\s\S]*?<\/Button>)/;
          if (!actions.test(source)) throw new Error('Recheck the Pages comment action order after updating the design system.');
          source = source.replace(actions, '$1$3$2');
        }
        if (path.endsWith('/@sentropic/design-system-svelte/dist/Combobox.svelte')) {
          // The pinned component only supports local substring filtering and plain labels.
          const adaptations = [
            [' options, value =', ' filterOptions = true, optionContent, options, value ='],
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
          // Keep the underlying dialog visible and inert while a confirmation owns focus.
          const adaptations = [
            ['if (!open) return;\n\tif (event.key === "Escape")',
              'if (!open || event.defaultPrevented || dialog?.inert) return;\n\tif (event.key === "Escape")'],
            ['Array.from(dialog.querySelectorAll(focusableSelector))',
              'Array.from(dialog.querySelectorAll(focusableSelector)).filter((element) => element.getClientRects().length)'],
            ['children, footer, onclose,', 'children, footer, headingIcon, restoreFocus = true, role = "dialog", onclose,'],
            ['tick().then(() => previousFocus?.focus());',
              'if (restoreFocus) tick().then(() => previousFocus?.focus());'],
            ['role="dialog"', '{role}'],
            ['<header class="st-modal__header">', '<header class="st-modal__header">{@render headingIcon?.()}'],
            ['tick().then(() => closeButton?.focus());',
              'tick().then(() => (dialog?.querySelector("[data-modal-initial-focus]") ?? closeButton)?.focus());'],
          ];
          for (const [before, after] of adaptations) {
            if (!source.includes(before)) throw new Error('Recheck Pages confirmations after updating the design system.');
            source = source.replace(before, after);
          }
        }
        const { js, css, warnings } = compile(source, { filename: path, generate: 'client', css: 'external' });
        if (css) styles.set(relative(app, path), css.code);
        return { contents: js.code, warnings: warnings.map((warning) => ({ text: warning.message })) };
      });
    },
  }],
});
if (!metafile.outputs['dist/shell.js'].inputs['shell/svelte/src/selection/Panel.svelte']?.bytesInOutput) {
  throw new Error('Recheck the Pages panel binding after updating the design system.');
}
for (const asset of ['inter-latin-wght-normal.woff2', 'Inter-LICENSE.txt']) {
  await copyFile(new URL('../../../site-header/src/fonts/' + asset, import.meta.url),
    new URL('../../dist/' + asset, import.meta.url));
}
for (const asset of ['SENT-logo-squared.svg', 'favicon.ico', 'manifest.webmanifest',
  'icon-192.png', 'icon-512.png', 'icon-512-maskable.png', 'apple-touch-icon.png']) {
  await copyFile(new URL('./assets/' + asset, import.meta.url), new URL('../../dist/' + asset, import.meta.url));
}

// Emit scoped CSS only for components retained in the JS bundle.
const componentImports = Object.keys(metafile.outputs['dist/shell.js'].inputs)
  .filter((path) => styles.has(path))
  .map((path) => `@import ${JSON.stringify('svelte-css:' + path)};`);
await build({
  absWorkingDir: app,
  stdin: {
    contents: [...componentImports, '@import "../site-header/src/bar.css";', '@import "./shell/svelte/src/style.css";'].join('\n'),
    loader: 'css',
    resolveDir: app,
  },
  outfile: 'dist/shell.css',
  external: ['/inter-latin-wght-normal.woff2'],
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

// Compile the inline frame script independently of the instance server bundle.
await build({
  absWorkingDir: app,
  entryPoints: ['shell/svelte/src/reader-header-frame.ts'],
  outfile: 'dist/reader-header.js',
  charset: 'ascii',
  minify: true,
  bundle: true,
  format: 'iife',
  target: 'es2022',
});

// Served only on the raw host alongside the unchanged pinned review agent.
await build({
  absWorkingDir: app,
  entryPoints: ['shell/svelte/src/selection/frame.js'],
  outfile: 'dist/selection.js',
  // The images omit tsconfig.json. Pin strict mode here and omit esbuild's
  // path comments so the digest depends on neither config discovery nor layout.
  tsconfigRaw: { compilerOptions: { alwaysStrict: true } },
  minify: true,
  bundle: true,
  format: 'iife',
  target: 'es2022',
});
const selection = await readFile(new URL('../../dist/selection.js', import.meta.url));
const digest = createHash('sha256').update(selection).digest('hex');
if (digest !== selectionDigest) {
  throw new Error(`Pages selection digest mismatch: built ${digest}, expected ${selectionDigest}`);
}
