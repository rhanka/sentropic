import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultTreeAdapter, parse } from 'parse5';
import { publishedIcon } from '../server/favicon.ts';
import { injectReaderAgent } from '../server/router.ts';
const tag = '<script defer src="/_reader/agent.js"></script><script defer src="/_reader/selection.js"></script>';
// Verbatim pre-fix injectReaderAgent, for full-parse offset equivalence.
function injectOld(bytes: Buffer) {
  const prefix = bytes.subarray(0, 3).toString('hex');
  const utf16 = prefix.startsWith('fffe') ? 'utf-16le' : prefix.startsWith('feff') ? 'utf-16be' : undefined;
  const bom = utf16 ? 2 : prefix === 'efbbbf' ? 3 : 0;
  const html = utf16 ? new TextDecoder(utf16).decode(bytes) : bytes.toString('latin1', bom);
  const { childNodes } = parse(html, { sourceCodeLocationInfo: true });
  const root = childNodes.filter(defaultTreeAdapter.isElementNode).find((n) => n.tagName === 'html');
  const head = root?.childNodes.filter(defaultTreeAdapter.isElementNode).find((n) => n.tagName === 'head');
  const doctype = childNodes.find(defaultTreeAdapter.isDocumentTypeNode);
  const position = head?.sourceCodeLocation?.endTag?.startOffset ?? head?.sourceCodeLocation?.startTag?.endOffset ??
    root?.sourceCodeLocation?.startTag?.endOffset ?? doctype?.sourceCodeLocation?.endOffset ?? 0;
  const offset = bom + position * (utf16 ? 2 : 1);
  const unit = Buffer.from(tag, utf16 ? 'utf16le' : 'ascii'); if (utf16 === 'utf-16be') unit.swap16();
  return Buffer.concat([bytes.subarray(0, offset), unit, bytes.subarray(offset)]);
}
// Edge corpus: fake </head>/<body> in scripts, styles, titles, comments, attributes; implicit heads; templates.
const corpus = [
  '<!doctype html><head><title>t</title></head><body>x</body>', '<head><script>const t="</head>";</script></head><p>x', '<head><!-- </head> --></head><p>x',
  '<head><title>a</head>b</title></head><p>x', '<head><style>a{content:"</head>"}</style></head><p>x', '<head data-x="</head>"><title>t</title></head><p>x',
  '<!doctype html><p>Café</p>', '<p>hi</p>', '<head><title>t</title><body>x',
  '<head><title>t</title><div>x</div></head>', '<head>hello</head><p>x', '<head> \n<title>t</title> </head><p>x',
  '<HTML><HEAD><TITLE>t</TITLE></HEAD><BODY>x', '<head><title>t</title></body><p>x', '<head><title>t</title></html><p>x',
  '<head><template></head></template></head><p>y', '<head><template><p>x</p></template></head><p>y', '<head><noscript><link rel="icon" href="/a.png"></noscript></head>',
  '<head><title>t</title></p></head><p>x', '<head><title>t</title><frameset></frameset>', '<head><script>var s="<body>";</script></head><p>x',
  '<head><title>t</title></head', '<head><meta content="a>b"></head><p>x', '<head><svg><script>a</head></script></svg></head><p>x',
  '<!doctype html>\r\n<head><script>const text = "</head>";</script></head><p>Bonjour</p>', '<!-- </head> --><head><title>t</title></head><p>x', '<!DOCTYPE html PUBLIC "-//W3C//DTD >//EN"><head></head><p>x',
  'junk<head><title>t</title></head>', '<head><<title>t</title></head>', '<head data-x="<body>"><title>t</title></head><p>x',
  '<head><script>if (a<b) c="<body>";</script></head><p>x', '<head><template><template></head></template></template></head><p>x', '<head><script>abc</head><p>x',
  '<head><!-- abc</head><p>x', '', 'hello world', '<head>',
  '<html lang="en"><p>x', '<head><title>t</title></head ><p>x', '<head><textarea></head></textarea></head><p>x', '</head><p>x', '<body><p>x',
  '<head><?pi </head> ?><title>t</title></head><p>x', '<head><![CDATA[</head>]]><title>t</title></head><p>x', '<head><head><title>t</title></head><p>x',
  '<body class="</head>"><p>x', '<head><script>a</script></head data-x=">"><p>x',
  '<head><script>a</script><script>b</script><style>c</style><script>d</script></head><p>x', '<head><style>a</style><style>b</style><title>t</title></head><p>x',
  '<head>&#32;<title>t</title></head><p>x', '<head>&#x20;<meta charset=utf-8></head><p>x', '<head><script><!--<script></script><p>x</p>--></script></head><p>y',
  '<head><script><!--<script></script></script></head><p>y', '<head><script>var s="<!--<script>";</script></head><p>y', '<head><meta content=a"b><title>t</title></head><p>x',
  "<head data-x=a'b><title>t</title></head><p>x", '<head><meta content=a"></head>"><title>t</title></head><p>x', '<head><template><svg><foreignObject><p>x</p></foreignObject></svg></template></head><p>y',
  '<head><template><math><annotation-xml encoding="text/html"><p></head></p></annotation-xml></math></template></head><p>y', '<head><template><svg><script>a</head></script></svg></template></head><p>y',
  '<head><!--' + 'x'.repeat(70_000) + '--></head><p>y', '<head><title>t</title><body><p>x</p>' + 'z'.repeat(70_000),
];
const encoded = (s: string, e: 'utf-8' | 'utf-16le' | 'utf-16be') => {
  const body = Buffer.from(s, e === 'utf-8' ? 'utf8' : 'utf16le'); if (e === 'utf-16be') body.swap16();
  const bom = e === 'utf-8' ? Buffer.from([0xef, 0xbb, 0xbf]) : e === 'utf-16le' ? Buffer.from([0xff, 0xfe]) : Buffer.from([0xfe, 0xff]);
  return Buffer.concat([bom, body]);
};

test('injection bytes match the full-parse result on every corpus case and encoding', () => {
  for (const source of corpus) assert.deepEqual(injectReaderAgent(Buffer.from(source, 'latin1')), injectOld(Buffer.from(source, 'latin1')), source);
  for (const e of ['utf-8', 'utf-16le', 'utf-16be'] as const) {
    for (const source of [corpus[0], corpus[1], corpus[6], corpus[12]]) assert.deepEqual(injectReaderAgent(encoded(source, e)), injectOld(encoded(source, e)), `${e} ${source}`);
  }
});

test('a ~4 MB body injects with a bounded heap delta', () => {
  injectReaderAgent(Buffer.from('<head></head><p>warm</p>'));
  const big = Buffer.from(`<head><title>t</title></head><body>${'<p>x</p>'.repeat(512 * 1024)}</body>`);
  const before = process.memoryUsage().heapUsed; const out = injectReaderAgent(big);
  const delta = process.memoryUsage().heapUsed - before;
  assert(delta < 32 * 1024 * 1024, `heap delta ${(delta / 1048576).toFixed(1)} MiB`);
  assert.equal(out.length, big.length + tag.length);
  assert.equal(out.indexOf(Buffer.from(tag)), big.indexOf(Buffer.from('</head>')));
});

test('publishedIcon finds the head icon without parsing the large body', async () => {
  const big = Buffer.from(`<head><link rel="icon" href="/favicon.svg"></head><body>${'<p>x</p>'.repeat(512 * 1024)}</body>`); const svg = Buffer.from('<svg/>');
  const icon = await publishedIcon({ getFile: async (_id, _rel, path) => path === 'index.html' ? { contentType: 'text/html', bytes: big } : path === 'favicon.svg' ? { contentType: 'image/svg+xml', bytes: svg } : null }, { id: 'x', releaseId: 'y' }, 'https://example.test');
  assert.deepEqual(icon, { type: 'image/svg+xml', bytes: svg });
});

test('consecutive scripts and styles in head terminate and match the full parse', { timeout: 10_000 }, () => {
  const source = `<head>${'<script>a</script><style>b</style>'.repeat(4096)}</head><p>x</p>`;
  assert.deepEqual(injectReaderAgent(Buffer.from(source, 'latin1')), injectOld(Buffer.from(source, 'latin1')));
});

test('no head close beyond the 1 MiB cap uses the defined prefix fallback', { timeout: 30_000 }, () => {
  const source = `<head><!--${'x'.repeat(2 * 1024 * 1024)}--></head><p>y</p>`;
  const out = injectReaderAgent(Buffer.from(source, 'latin1'));
  assert.equal(out.indexOf(Buffer.from(tag)), '<head>'.length);
  assert.equal(out.length, Buffer.byteLength(source, 'latin1') + tag.length);
});

test('publishedIcon precedence is the last resolvable head icon; body-only icons are not discovered', async () => {
  const svgA = Buffer.from('<svg>a</svg>'), svgB = Buffer.from('<svg>b</svg>');
  const reader = (html: string, icons: Record<string, Buffer>) => ({ getFile: async (_id: string, _rel: string, path: string) => path === 'index.html' ? { contentType: 'text/html', bytes: Buffer.from(html) } : icons[path] ? { contentType: 'image/svg+xml', bytes: icons[path] } : null });
  const twoIcons = '<head><link rel="icon" href="/a.svg"><link rel="icon" href="/b.svg"></head><p>x</p>';
  const page = { id: 'x', releaseId: 'y' }, origin = 'https://example.test';
  assert.deepEqual(await publishedIcon(reader(twoIcons, { 'a.svg': svgA, 'b.svg': svgB }), page, origin), { type: 'image/svg+xml', bytes: svgB });
  assert.deepEqual(await publishedIcon(reader(twoIcons, { 'a.svg': svgA }), page, origin), { type: 'image/svg+xml', bytes: svgA });
  const bodyOnly = `<head><title>t</title></head><body><link rel="icon" href="/a.svg">${'<p>x</p>'.repeat(1024)}</body>`;
  assert.equal(await publishedIcon(reader(bodyOnly, { 'a.svg': svgA }), page, origin), undefined);
});
