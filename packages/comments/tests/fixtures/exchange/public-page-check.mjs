// Does a public page hold one volume with its block in two languages (lot S12)? The page is invented, the check is the real one,
// read with `git show` from origin/main and run from a folder that is removed at the end. No repository file is changed.
//   node --max-old-space-size=600 public-page-check.mjs          about 10 s
// parse5 is the copy at the root of the repository (7.3.0); Pages uses 8.1.1, so the time is near, not exact.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const here = dirname(fileURLToPath(import.meta.url));
const block = execFileSync(process.execPath, ['--max-old-space-size=600', join(here, 'references-size.mjs'), '--write', 'B', '2'], { maxBuffer: 2 ** 26 }).toString();
const { places, references } = JSON.parse(block);

/** `size` bytes of page: titles, passages with their anchor, marks, and a drawing now and then. Then the block. */
function page(size, marks, end = '') {
  const words = references.flatMap((entry) => (Array.isArray(entry.text) ? entry.text : []));
  const parts = ['<!doctype html><html lang="fr" data-document-id="jardin-2" data-document-version="3"><head><meta charset="utf-8"><title>Jardin</title><style>p{margin:0}</style></head><body>'];
  let bytes = 0, at = 0, mark = 0;
  while (bytes < size) {
    const place = places[at % places.length], words1 = words[at % words.length], words2 = words[(at * 7 + 3) % words.length];
    let html = `<div class="ds-block ds-block--text" data-state="kept" data-anchor-id="${place.anchor}"><p class="ds-block__text">${words1}</p><details class="ds-block__origin"><summary aria-label="Voir l’origine">Origine</summary><p>${words2}</p></details></div>\n`;
    if (at % 60 === 0) html += `<figure><svg role="group" aria-label="Figure" viewBox="0 0 900 600">${Array.from({ length: 14 }, (_, i) => `<g class="card" transform="translate(${i * 60} 40)"><rect width="180" height="72" rx="6" fill="var(--card)" stroke="var(--line)"/><text x="12" y="28"><tspan>${words1.slice(0, 24)}</tspan></text><path d="M0 72C10 90 30 110 60 ${i * 9}"/></g>`).join('')}</svg></figure>\n`;
    bytes += Buffer.byteLength(html);
    for (let i = 0; i < 4 && mark < marks; i += 1, mark += 1) html += `<a href="#ref-${references[mark % references.length].id}">mot</a> `;
    parts.push(html);
    at += 1;
  }
  parts.push(`<script type="application/json" id="document-references">${block}</script>${end}</body></html>`);
  return Buffer.from(parts.join(''));
}

const compile = (name, code) => writeFileSync(join(folder, name), ts.transpileModule(code.replace(/'(?:@sentropic\/artifacts\/server\/mime|\.\/public-scan\.ts)'/g, (from) => from.includes('mime') ? "'./mime.mjs'" : "'./public-scan.mjs'"),
  { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText);

const folder = mkdtempSync(join(here, '.check-'));
try {
  for (const file of ['public-scan', 'public-rules']) compile(`${file}.mjs`, execFileSync('git', ['show', `origin/main:packages/pages/server/v1/${file}.ts`], { cwd: here, maxBuffer: 2 ** 24 }).toString());
  const mime = execFileSync('git', ['show', 'origin/main:packages/artifacts/src/server/mime.ts'], { cwd: here }).toString();
  compile('mime.mjs', `${mime.match(/^(?:export )?const TEXT_MIME_PATTERN[\s\S]*?;$/m)[0]}\nexport const TEXT_MIME_RE = new RegExp(TEXT_MIME_PATTERN);\n`);
  const { checkVersion } = await import(join(folder, 'public-rules.mjs'));
  // The third page is the control: a password field after everything else. If it is accepted, the check has read nothing.
  // 4.0 MB: the volume measured by the design system, 3.7 MB, and its comment module. 5.4 MB: the same with its own text in both
  // languages (29 % of text in the sample of the design system, and the tags), so with its marks twice.
  for (const [label, size, marks, end] of [['one language in the text', 4.0e6, 12_171], ['both languages in the text', 5.4e6, 24_342], ['the largest page of 10 MiB, password field at the end', 7.8e6, 24_342, '<input type="password">']]) {
    const bytes = page(size, marks, end);
    for (const maxTextMiB of [4, 8, 10]) {
      const start = performance.now();
      const { verdict, reasons } = await checkVersion([{ path: 'index.html', mimeType: 'text/html', size: bytes.length, read: async () => bytes }], { maxTextMiB });
      console.log(`${label}: ${(bytes.length / 1e6).toFixed(1)} MB = ${(bytes.length / 2 ** 20).toFixed(1)} MiB; limit ${maxTextMiB} MiB: ${verdict} in ${(performance.now() - start).toFixed(0)} ms ${JSON.stringify(reasons)}`);
    }
  }
} finally {
  rmSync(folder, { recursive: true });
}
