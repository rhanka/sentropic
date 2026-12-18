// Build step for xterm under `style-src 'self'`. xterm writes its theme into
// three `<style>` elements and its 24-bit colours into `style` attributes; the
// policy refuses both, which leaves dark text in the page font on a dark screen.
// The elements become constructed sheets (`csp-style.ts`), the attributes CSSOM
// writes. The release is pinned: another shape of it fails the build.
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const rewrites = [
  { sites: 3, pattern: /([\w$.]+)\.createElement\("style"\)/gu, replacement: 'createCspStyle($1)' },
  {
    sites: 1, pattern: /([\w$]+)\.setAttribute\("style",`\$\{\1\.getAttribute\("style"\)\|\|""\}\$\{([\w$]+)\};`\)/gu,
    replacement: '$1.style.cssText+=`${$2};`',
  },
];

export function rewriteXterm(source) {
  let text = source;
  for (const { sites, pattern, replacement } of rewrites) {
    const found = [...text.matchAll(pattern)].length;
    if (found !== sites) throw new Error(`xterm has ${found} sites for ${replacement}, expected ${sites}`);
    text = text.replace(pattern, replacement);
  }
  return `import{createCspStyle}from"./csp-style.ts";\n${text}`;
}

/** Refuses a bundle that still injects styles the page policy blocks. */
export function assertNoInlineStyle(bundle) {
  if (/createElement\(["'`]style["'`]\)|setAttribute\(["'`]style["'`]/u.test(bundle)) {
    throw new Error("the bundle injects styles that `style-src 'self'` refuses");
  }
}

export const xtermCsp = {
  name: 'xterm-csp',
  setup(build) {
    build.onLoad({ filter: /@xterm\/xterm\/lib\/xterm\.mjs$/ }, async ({ path }) => ({
      contents: rewriteXterm(await readFile(path, 'utf8')),
      loader: 'js',
      resolveDir: fileURLToPath(new URL('./', import.meta.url)),
    }));
  },
};
