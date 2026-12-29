// Bench page fixtures and the section-6 Find computation, reduced to pages
// with an explicit head start tag (the parse5-grade choice is production
// code, tested by packages/pages/tests/head-prefix.test.ts, not re-proven here).
export const FILE_TXT = 'hello-private-files\n';
export const INJECTED = `<script>(window.__o=window.__o||[]).push('injected')</script>`;
export const ACCENT_INJECTED = `<script>window.__word="café"</script>`;
const OWN = `<script>(window.__o=window.__o||[]).push('own')</script>`;

// End offset (string index) of the first real head start tag, quote-aware.
export function headTagEnd(html) {
  const lower = html.toLowerCase();
  let i = lower.indexOf('<head');
  while (i >= 0) {
    const c = html[i + 5];
    if (c === '>' || c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '/') break;
    i = lower.indexOf('<head', i + 1);
  }
  if (i < 0) return -1;
  let quote = '';
  for (let j = i + 5; j < html.length; j++) {
    const ch = html[j];
    if (quote) { if (ch === quote) quote = ''; }
    else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '>') return j + 1;
  }
  return -1;
}

// Section 6 step 2 at a given offset N (string index): longest text of at
// most 64 bytes ending at N whose first case-insensitive occurrence is at
// that place; if it appears earlier, the text following N instead.
export function findAt(html, n) {
  const buf = Buffer.from(html, 'utf8');
  const at = Buffer.byteLength(html.slice(0, n), 'utf8');
  const start = Math.max(0, at - 64);
  const candidate = buf.subarray(start, at);
  const lowerAll = Buffer.from(buf.toString('utf8').toLowerCase(), 'utf8');
  const lowerCand = Buffer.from(candidate.toString('utf8').toLowerCase(), 'utf8');
  if (lowerAll.indexOf(lowerCand) === start) return { find: candidate.toString('utf8'), after: false };
  const following = buf.subarray(at, at + 64).toString('utf8');
  const lowerFollow = Buffer.from(following.toLowerCase(), 'utf8');
  return lowerAll.indexOf(lowerFollow) === at ? { find: following, after: true } : null;
}

export function findFor(html) {
  const n = headTagEnd(html);
  return n < 0 ? null : findAt(html, n);
}

// Expected served string for a fixture, computed independently of nginx.
export function applyInsert(html, script = INJECTED) {
  const f = findFor(html);
  if (!f) return null;
  const i = html.toLowerCase().indexOf(f.find.toLowerCase());
  return f.after
    ? html.slice(0, i) + script + f.find + html.slice(i + f.find.length)
    : html.slice(0, i) + f.find + script + html.slice(i + f.find.length);
}

export const CORPUS = [
  '<!doctype html><head><title>t</title></head><body>x</body>',
  `<head><script>const t="</head>";(window.__o=window.__o||[]).push('own')</script></head><p>x`,
  '<HTML><HEAD><TITLE>t</TITLE></HEAD><BODY>x',
  '<!doctype html><p>Café</p>',
  '<head data-x="</head>"><title>t</title></head><p>x',
  '<head><title>t</title><body>x',
  '<!-- </head> --><head><title>t</title></head><p>x',
  '<head><template></head></template></head><p>y',
];

const largePad = 16374; // <head> ends at 16387, straddling the 16 KiB proxy buffer
const OBJECTS = {
  'file.txt': { type: 'text/plain', body: FILE_TXT },
  'data.bin': { type: 'application/octet-stream', body: Buffer.from({ length: 1024 }, (_, i) => i % 256) },
  'page.html': { type: 'text/html', body: `<!doctype html><head>${OWN}<title>Page</title></head><body><h1>hi</h1></body>` },
  'accents.html': { type: 'text/html', body: `<!doctype html><head><title>Café — déjà vu</title>${OWN}</head><body><p>Crème brûlée, café</p></body>` },
  'large.html': { type: 'text/html', body: `<!--${'x'.repeat(largePad)}--><head>${OWN}<title>large</title></head><body><p>${'z'.repeat(180000)}</p></body>` },
  'repeat.html': { type: 'text/html', body: `<head><head>${OWN}</head><p>repeat</p>` },
  'empty.html': { type: 'text/html', body: '' },
  'nohead.html': { type: 'text/html', body: '<p>hi</p>' },
};
CORPUS.forEach((html, i) => { OBJECTS[`corpus-${i}.html`] = { type: 'text/html', body: html }; });
export { OBJECTS };
