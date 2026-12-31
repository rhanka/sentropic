// Objects of the bench, and the search text of DESIGN.md section 6. A page is a latin1 string: one character, one byte.
import { randomBytes } from "node:crypto";
import { lower } from './lib.mjs';

// The scripts inserted in a page: 1 KB like the real ones, with the characters that nginx or a header could spoil.
export const SCRIPTS = `<script>/* ${'"quoted" | $1 $object \\ '.repeat(35)}*/document.documentElement.dataset.order='i'</script>` +
  '<script src="/_reader/agent.js"></script>';
export const AGENT = "document.documentElement.dataset.order+='r'";
const OWN = "<script>document.documentElement.dataset.order+='o'</script>";

const usable = (s) => /^[^\x00-\x20\x7f]([^\x00-\x1f\x7f]*[^\x00-\x20\x7f])?$/.test(s);
/** Section 6: the longest usable text that ends at the place, else the one that follows it, if its first occurrence is there. */
export function findText({ html, place }) {
  if (/^(\xff\xfe|\xfe\xff)/.test(html)) return null; // UTF-16: the scripts cannot be written in a header
  const text = lower(html);
  for (const after of [false, true]) {
    for (let size = 64; size > 0; size--) {
      const start = after ? place : place - size, find = html.slice(Math.max(0, start), start + size);
      if (find.length < size || !usable(find)) continue;
      if (text.indexOf(lower(find)) === start) return { find, after };
      break; // a shorter text appears at least as early
    }
  }
  return null;
}

// @@ marks the place where the scripts go.
function page(marked) {
  const [before, after] = Buffer.from(marked, 'utf8').toString('latin1').split('@@');
  return { html: before + after, place: before.length };
}

const POLICY = '<meta http-equiv="Content-Security-Policy" content="script-src \'nonce-own\'">', LONG = 'x'.repeat(70_000);
// The pages of packages/pages/tests/head-prefix.test.ts, with the place that test gives.
const AFTER_HEAD = [
  '<script>const t="</head>";</script></head><p>x', '<!-- </head> --></head><p>x', '<title>a</head>b</title></head><p>x',
  '<style>a{content:"</head>"}</style></head><p>x', '<title>t</title><body>x', '<title>t</title><div>x</div></head>', 'hello</head><p>x',
  ' \n<title>t</title> </head><p>x', '<title>t</title></body><p>x', '<title>t</title></html><p>x', '<template></head></template></head><p>y',
  '<template><p>x</p></template></head><p>y', '<noscript><link rel="icon" href="/a.png"></noscript></head>', '<title>t</title></p></head><p>x',
  '<title>t</title><frameset></frameset>', '<script>var s="<body>";</script></head><p>x', '<title>t</title></head', '<meta content="a>b"></head><p>x',
  '<svg><script>a</head></script></svg></head><p>x', '<<title>t</title></head>', '<script>if (a<b) c="<body>";</script></head><p>x',
  '<template><template></head></template></template></head><p>x', '<script>abc</head><p>x', '<!-- abc</head><p>x', '', '<title>t</title></head ><p>x',
  '<textarea></head></textarea></head><p>x', '<?pi </head> ?><title>t</title></head><p>x', '<![CDATA[</head>]]><title>t</title></head><p>x',
  '<head><title>t</title></head><p>x', '<script>a</script></head data-x=">"><p>x', '&#32;<title>t</title></head><p>x',
  '<script>a</script><script>b</script><style>c</style><script>d</script></head><p>x', '<style>a</style><style>b</style><title>t</title></head><p>x',
  '&#x20;<meta charset=utf-8></head><p>x', '<script><!--<script></script><p>x</p>--></script></head><p>y', `<!--${LONG}--></head><p>y`,
  '<script><!--<script></script></script></head><p>y', '<script>var s="<!--<script>";</script></head><p>y', `<title>t</title>${POLICY}<!--${LONG}`,
  '<meta content=a"b><title>t</title></head><p>x', '<meta content=a"></head>"><title>t</title></head><p>x', `<!--${POLICY}--><title>t</title></head><p>x`,
  '<template><svg><foreignObject><p>x</p></foreignObject></svg></template></head><p>y', `<title>t</title><body><p>x</p>${'z'.repeat(70_000)}`,
  '<template><math><annotation-xml encoding="text/html"><p></head></p></annotation-xml></math></template></head><p>y',
  '<template><svg><script>a</head></script></svg></template></head><p>y', `<template><template>${POLICY}</template></template></head><p>x`,
  `<script>const m = \`${POLICY}\`</script><title>${POLICY}</title></head><p>x`, `<title>t</title></head><body>${POLICY}`,
  '<meta http-equiv="Content-Security-Policy-Report-Only" content="default-src \'none\'"></head>',
];
const ELSEWHERE = [
  '<!doctype html><head>@@<title>t</title></head><body>x</body>', '<head data-x="</head>">@@<title>t</title></head><p>x', '<!doctype html>@@<p>Café</p>',
  '@@<p>hi</p>', '<HTML><HEAD>@@<TITLE>t</TITLE></HEAD><BODY>x', '<!-- </head> --><head>@@<title>t</title></head><p>x', '@@hello world', '@@',
  '<!doctype html>\r\n<head>@@<script>const text = "</head>";</script></head><p>Bonjour</p>', '<head data-x="<body>">@@<title>t</title></head><p>x',
  '<!DOCTYPE html PUBLIC "-//W3C//DTD >@@//EN"><head></head><p>x', '@@junk<head><title>t</title></head>', '<html lang="en">@@<p>x', '@@</head><p>x',
  '\ufeff@@<p>hi</p>', '\ufeff<!doctype html><head>@@<title>t</title></head><p>x',
  '@@<body><p>x', '@@<body class="</head>"><p>x', "<head data-x=a'b>@@<title>t</title></head><p>x", '@@<!doctype html', `@@<!--${LONG}--><head></head><p>y`,
  `<!doctype html><html lang="fr"><head data-x="a">@@<title>t</title><script>/*${LONG}*/</script></head><p>y`, `<!doctype html>@@<title>t</title><!--${LONG}`,
];
const named = (prefix, list) => list.map((marked, i) => [`${prefix}-${i}.html`, page(marked)]);
export const CORPUS = Object.fromEntries([...named('head', AFTER_HEAD.map((rest) => `<head>@@${rest}`)), ...named('place', ELSEWHERE)]);

// Pages of the bench itself: the page's own script must run after the inserted ones.
export const ORDER = Object.fromEntries(Object.entries({
  'order-head.html': `<!doctype html><html><head>@@${OWN}<title>t</title></head><body>x`, 'order-doctype.html': `<!doctype html>@@${OWN}<p>x`,
  'order-start.html': `@@${OWN}<p>x`, 'order-accents.html': `<!doctype html><!-- Crème brûlée | déjà vu à la carte --><head>@@<title>Café, crème brûlée</title>${OWN}`,
  'order-text-after.html': `<!-- <HEAD> -->\n<head>@@${OWN}<title>the text before the place appears earlier: the text after it is used</title>`,
  'order-large.html': `<!doctype html><head>@@${OWN}</head><body>${'é'.repeat(1_000_000)}`,
}).map(([key, marked]) => [key, page(marked)]));
// No usable text: both sides appear earlier; a page that starts with a space; UTF-16.
export const REFUSED = { 'refused-both.html': page('<!-- <head><title> -->\n<head>@@<title>\nt</title>'), 'refused-space.html': page('@@ \n<p>x'),
  'refused-utf16.html': { html: '\xff\xfe' + Buffer.from('<head><p>x', 'utf16le').toString('latin1'), place: 14 } };

export const PAGES = { ...CORPUS, ...ORDER, ...REFUSED, 'page.html': page('<!doctype html><head>@@<title>t</title></head><body>x</body>') };
// Synthetic 2.1 MB page with inline images and repeated markup.
export const CPU_PAGE = page('<!doctype html><head>@@<title>Bench</title></head><body>' +
  '<img src="data:image/png;base64,' + randomBytes(550_000).toString('base64') + '">' +
  '<p>Published content</p>'.repeat(59_000) + '</body>');
export const FILES = { 'file.txt': 'hello-private-files\n', 'asset.js': '/* asset */'.padEnd(50_000, 'a'),
  "asset.css": "p{color:blue}".repeat(100), "asset.json": "[]".repeat(600), "asset.svg": "<svg></svg>".repeat(100),
  'data.bin': Buffer.from(Array.from({ length: 300_000 }, (_, i) => i % 251)).toString('latin1') };
/** A page of the store double whose search text starts n bytes further: the sweep that crosses every buffer edge of nginx. */
export function padPage(key) {
  const n = /^double\/pad-(\d+)\.html$/.exec(key)?.[1];
  return n && page(`<!--${'x'.repeat(n)}--><head>@@<title>t</title></head><body>${'y'.repeat(40_000)}`);
}
