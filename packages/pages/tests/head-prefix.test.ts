import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultTreeAdapter, parse, type DefaultTreeAdapterTypes } from 'parse5';
import { publishedIcon } from '../server/favicon.ts';
import { MAX_PREFIX, parseHeadPrefix } from '../server/head-prefix.ts';
import { readerLinkScript } from '../server/reader-links.ts';
import { readerHeaderScript } from '../server/reader-header-script.ts';
import { readerAgentTag } from '../server/reader-agent-payload.ts';
import { readerAgentInsertion } from '../server/router.ts';
import { insertedBody } from '../server/stream.ts';
const tag = '<script src="/_reader/agent.js"></script><script src="/_reader/selection.js"></script>';
function injectReaderAgent(bytes: Buffer) {
  const { offset, bytes: unit } = readerAgentInsertion(bytes);
  return Buffer.concat([bytes.subarray(0, offset), unit, bytes.subarray(offset)]);
}
// Find the opening tags with a full parse to compare against bounded insertion.
function injectFullParse(bytes: Buffer) {
  const prefix = bytes.subarray(0, 3).toString('hex');
  const utf16 = prefix.startsWith('fffe') ? 'utf-16le' : prefix.startsWith('feff') ? 'utf-16be' : undefined;
  const bom = utf16 ? 2 : prefix === 'efbbbf' ? 3 : 0;
  const html = utf16 ? new TextDecoder(utf16).decode(bytes) : bytes.toString('latin1', bom);
  const { childNodes } = parse(html, { sourceCodeLocationInfo: true });
  const root = childNodes.filter(defaultTreeAdapter.isElementNode).find((n) => n.tagName === 'html');
  const head = root?.childNodes.filter(defaultTreeAdapter.isElementNode).find((n) => n.tagName === 'head');
  const doctype = childNodes.find(defaultTreeAdapter.isDocumentTypeNode);
  const position = head?.sourceCodeLocation?.startTag?.endOffset ??
    root?.sourceCodeLocation?.startTag?.endOffset ?? doctype?.sourceCodeLocation?.endOffset ?? 0;
  const offset = bom + position * (utf16 ? 2 : 1);
  const unit = Buffer.from(tag, utf16 ? 'utf16le' : 'ascii'); if (utf16 === 'utf-16be') unit.swap16();
  return Buffer.concat([bytes.subarray(0, offset), unit, bytes.subarray(offset)]);
}
const policy = '<meta http-equiv="Content-Security-Policy" content="script-src \'nonce-own\'">';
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
  '<head><title>t</title><body><p>x</p>' + 'z'.repeat(70_000),
  `<head><!--${policy}--><title>t</title></head><p>x`,
  `<head><template><template>${policy}</template></template></head><p>x`,
  `<head><script>const m = \`${policy}\`</script><title>${policy}</title></head><p>x`,
  '<head><meta http-equiv="Content-Security-Policy-Report-Only" content="default-src \'none\'"></head>',
  `<head><title>t</title></head><body>${policy}`,
];
// A head or comment may extend beyond the 64 KiB window.
// Each page is given as what precedes the tag and what follows it.
const long = `<script>/*${'x'.repeat(70_000)}*/</script>`;
const fallback = [
  ['<head>', `<!--${'x'.repeat(70_000)}--></head><p>y`], ['<!doctype html><html lang="fr"><head data-x="a">', `<title>t</title>${long}</head><p>y`],
  ['<head>', `<title>t</title>${policy}${long}</head><p>y`],
  ['<head>', `${policy}<title>t</title><META CONTENT="img-src *" HTTP-EQUIV=" content-security-policy "><style>a{}</style>${long}</head><p>y`],
  ['<head>', `<meta http-equiv="refresh" content="9">${long}${policy}</head><p>y`],
  ['<!doctype html>', `<title>t</title>${long}<p>y`], ['', `<!--${'x'.repeat(70_000)}--><head></head><p>y`],
];
const encoded = (s: string, e: 'utf-8' | 'utf-16le' | 'utf-16be') => {
  const body = Buffer.from(s, e === 'utf-8' ? 'utf8' : 'utf16le'); if (e === 'utf-16be') body.swap16();
  const bom = e === 'utf-8' ? Buffer.from([0xef, 0xbb, 0xbf]) : e === 'utf-16le' ? Buffer.from([0xff, 0xfe]) : Buffer.from([0xfe, 0xff]);
  return Buffer.concat([bom, body]);
};

test('injection bytes match the full-parse result on every corpus case and encoding', () => {
  for (const source of corpus) assert.deepEqual(injectReaderAgent(Buffer.from(source, 'latin1')), injectFullParse(Buffer.from(source, 'latin1')), source);
  for (const e of ['utf-8', 'utf-16le', 'utf-16be'] as const) {
    for (const source of [corpus[0], corpus[1], corpus[6], corpus[12]]) assert.deepEqual(injectReaderAgent(encoded(source, e)), injectFullParse(encoded(source, e)), `${e} ${source}`);
  }
});

test('the scripts of a page fit in one header line, as nginx receives them', () => {
  const site = 'https://pages.example.org';
  const scripts = readerLinkScript(site) + readerAgentTag + readerHeaderScript(site);
  assert.match(scripts, /^<script>[\x20-\x7e]+<\/script>$/);
  // nginx reads the headers of an answer into 16 KiB (proxy_buffer_size); the signed address needs about 1 KiB.
  assert.ok(scripts.length < 8 * 1024, `${scripts.length} bytes of scripts`);
});

test('header gesture injection is ASCII and retains UTF-16 byte order and the legacy charset window', () => {
  const scripts = readerHeaderScript('https://pages.example.org');
  assert.match(scripts, /^[\x00-\x7f]+$/);
  const before = '<!doctype html><head>';
  const body = '</head><p>Café</p>';
  for (const encoding of ['utf-16le', 'utf-16be'] as const) {
    const bytes = encoded(before + body, encoding);
    const insertion = readerAgentInsertion(bytes, scripts, true);
    assert.deepEqual(Buffer.concat([bytes.subarray(0, insertion.offset), insertion.bytes, bytes.subarray(insertion.offset)]),
      encoded(before + scripts + body, encoding));
  }
  const meta = '<meta charset="windows-1252">';
  const legacy = Buffer.from(before + meta + body, 'latin1');
  const insertion = readerAgentInsertion(legacy, scripts, true);
  assert.equal(insertion.offset, (before + meta).length);
  assert.deepEqual(insertion.bytes, Buffer.from(scripts, 'ascii'));
});

test('a head that goes on beyond the window gets the tag at its start, even with multiple or later policies', () => {
  for (const [before, after] of fallback) {
    for (const e of ['latin1', 'utf-8', 'utf-16le', 'utf-16be'] as const) {
      const bytes = e === 'latin1' ? Buffer.from(before + after, e) : encoded(before + after, e);
      const { offset } = readerAgentInsertion(bytes);
      assert.equal(offset, e === 'latin1' ? before.length : encoded(before, e).length, `${e} ${before}`);
    }
  }
});

test('an incomplete doctype puts the scripts immediately after the BOM', () => {
  for (const e of ['utf-8', 'utf-16le', 'utf-16be'] as const) {
    const width = e === 'utf-8' ? 1 : 2;
    const bom = encoded('', e).length;
    const units = (MAX_PREFIX - bom) / width;
    const open = '<!doctype html PUBLIC "';
    const closed = '<!doctype html'.padEnd(units - 1, ' ') + '>';
    assert.equal(readerAgentInsertion(encoded(closed, e)).offset, MAX_PREFIX, e);
    for (const source of ['<!doctype html', '<!doctype html '.padEnd(units + 1, 'x') + '>', open.padEnd(units, 'x') + '"><p>x']) {
      assert.equal(readerAgentInsertion(encoded(source, e)).offset, bom, e);
    }
  }
  assert.equal(readerAgentInsertion(Buffer.from('<!doctype html')).offset, 0);
});

test('legacy pages keep the end of the head when their encoding could hide or lose the scripts', () => {
  const start = '<!doctype html><head>';
  const scripts = readerLinkScript('https://pages.sent-tech.ca') + tag;
  const quoted = `<meta charset="windows-1252" data-x=">${'a'.repeat(260)}">`;
  assert.ok(start.length + policy.length + '<noscript>'.length + quoted.length + scripts.length > 1024);
  const cases = [
    ['<!doctype html><!--\x1b$B--><head>', `<meta charset="iso-2022-jp">${policy}<!--\x1b(B-->`],
    [start, `${policy}<noscript>${quoted}</noscript>`],
    [start, '<title>charset=utf-8></title>'],
    [start, "<meta charset=utf-8'>"],
    [start, '<meta data-x="<meta charset=utf-8>" data-tail="' + 'a'.repeat(350) + '">'],
    [start, '<noscript><meta charset=utf-8 ' + 'data-x=1 '.repeat(120) + '></noscript>'],
    [start, '<!--' + ' '.repeat(1024) + '\x1b-->'],
  ];
  for (const [before, head] of cases) {
    const page = Buffer.from(before + head + '</head><body>x', 'latin1');
    const insertion = readerAgentInsertion(page, scripts, true);
    assert.equal(insertion.offset, (before + head).length, head.slice(0, 100));
    assert.equal(insertion.bytes.toString(), scripts);
    assert.equal(readerAgentInsertion(page, scripts).offset, before.length);
    assert.equal(readerAgentInsertion(encoded(before + head + '</head><body>x', 'utf-8'), scripts, true).offset, before.length + 3);
  }
  for (const meta of ['<meta charset="utf-8">', '<meta http-equiv="Content-Type" content="text/html; charset=utf-8" />',
    '<meta content="text/html; charset=utf-8" http-equiv="Content-Type">', '<meta charset=utf-8 data-x=">">']) {
    const before = start.padEnd(1024 - scripts.length - meta.length);
    const head = before + meta + policy;
    assert.equal(readerAgentInsertion(Buffer.from(head + '</head><body>x'), scripts, true).offset, start.length);
    assert.equal(readerAgentInsertion(Buffer.from(' ' + head + '</head><body>x'), scripts, true).offset, head.length + 1);
  }
  const beforeLongHead = start + '<!--\x1b-->' + policy;
  assert.equal(readerAgentInsertion(Buffer.from(beforeLongHead + long + '</head><body>x'), scripts, true).offset, beforeLongHead.length);
});

test('a CSP meta without content follows the scripts', () => {
  const before = '<!doctype html><head><meta http-equiv="Content-Security-Policy"><title>Café</title>';
  assert.deepEqual(injectReaderAgent(Buffer.from(before + '</head>')), Buffer.from(before.replace('<head>', '<head>' + tag) + '</head>'));
});

test('the first real head policy follows the scripts without changing any original bytes, attributes or document mode', () => {
  const cases = [
    ['<!DOCTYPE html><HTML lang="fr"><HEAD data-x=">">', `<title>t</title>${policy}${policy}</HEAD><body>OK`],
    ['<head>', '<META CONTENT="script-src \'none\'" HTTP-EQUIV="Content&#45;SeCurity&#x2D;Policy"></head>'],
    ['<head>', `<!--${policy}--><template>${policy}</template>${policy}<p>x`],
    ['<!doctype html><html dir="rtl">', `${policy}<head data-ignored="yes"><title>t</title></head>`],
    ['<!--hi--><!doctype html>', `${policy}<p>no explicit head`],
    ['', `${policy}<head><title>t</title></head>`],
  ];
  const layout = (source: string) => {
    const doc = parse(source);
    const root = doc.childNodes.find(defaultTreeAdapter.isElementNode)!;
    const head = root.childNodes.find(defaultTreeAdapter.isElementNode)!;
    return [doc.mode, root.attrs, head.attrs];
  };
  for (const [before, after] of cases) {
    const original = before + after;
    const expected = before + tag + after;
    const served = injectReaderAgent(Buffer.from(original));
    assert.deepEqual(layout(served.toString()), layout(original));
    assert.deepEqual(served, Buffer.from(expected));
    for (const e of ['utf-8', 'utf-16le', 'utf-16be'] as const) {
      assert.deepEqual(injectReaderAgent(encoded(original, e)), encoded(expected, e), e);
    }
  }
});

test('a conflicting author charset near byte 1024 does not move insertion on UTF-8 pages', () => {
  const scripts = readerLinkScript('https://pages.example.org') + tag;
  const start = '<!doctype html><head>';
  for (const meta of ['<META CHARSET="windows-1252">', '<meta http-equiv=Content-Type content="text/html; charset=iso-2022-jp">']) {
    const before = start.padEnd(1024 - meta.length) + meta;
    for (const after of [`${policy}</head>`, `${policy}${long}`, long]) {
      const { offset, bytes } = readerAgentInsertion(Buffer.from(before + after), scripts);
      assert.equal(offset, start.length);
      assert.equal(bytes.toString(), scripts);
    }
  }
});

test('streaming a single 860 KB index starts after one prefix and adds just one copy of the scripts', async () => {
  const before = '<!doctype html><head>';
  const after = '--><h1>x</h1>';
  const html = (before + policy + '<!--').padEnd(860_000 - after.length, 'x') + after;
  const stored = Buffer.from(html);
  let read = 0;
  const source = (async function* () {
    for (let offset = 0; offset < stored.length; offset += MAX_PREFIX) {
      read++;
      yield stored.subarray(offset, offset + MAX_PREFIX);
    }
  })();
  const out: Uint8Array[] = [];
  for await (const part of insertedBody(source, readerAgentInsertion)) {
    if (!out.length) assert.equal(read, 1);
    out.push(part);
  }
  const served = Buffer.concat(out);
  assert.equal(served.indexOf(tag), before.length);
  assert.equal(served.length, 860_000 + tag.length);
  assert.equal(served.toString().replace(tag, ''), html);
});

test('a page received in any chunks gets the bytes of the page read whole', async () => {
  const cut = async (bytes: Buffer, size: number) => {
    const out: Uint8Array[] = [];
    const source = (async function* () { for (let at = 0; at < bytes.length; at += size) yield bytes.subarray(at, at + size); })();
    for await (const chunk of insertedBody(source, readerAgentInsertion)) out.push(chunk);
    return Buffer.concat(out);
  };
  const sources = [...corpus.filter((source) => source.length < 1000), 'x', fallback[2].join('')];
  for (const source of sources) {
    for (const bytes of [Buffer.from(source, 'latin1'), encoded(source, 'utf-8'), encoded(source, 'utf-16le'), encoded(source, 'utf-16be')]) {
      const expected = injectReaderAgent(bytes);
      // One byte, seven bytes, and a chunk that ends where the tag goes.
      for (const size of [1, 7, Math.max(1, readerAgentInsertion(bytes).offset)]) assert.deepEqual(await cut(bytes, size), expected, source.slice(0, 80));
    }
  }
  // A character cut by the end of the window, at each of its bytes.
  for (const e of ['utf-8', 'utf-16le', 'utf-16be'] as const) {
    for (let shift = 0; shift < 4; shift++) {
      const bytes = encoded(`<head><title>${'x'.repeat(shift)}</title></head>${'\u{1f600}'.repeat(20_000)}`, e);
      assert.deepEqual(await cut(bytes, 64 * 1024), injectFullParse(bytes), `${e} ${shift}`);
    }
  }
});

test('the scripts follow the opening head whether it ends inside or outside the window', () => {
  for (const e of ['utf-8', 'utf-16le', 'utf-16be'] as const) {
    const wide = e === 'utf-8' ? 1 : 2;
    const units = (MAX_PREFIX - (e === 'utf-8' ? 3 : 2)) / wide;
    const page = (extra: number) => encoded(`<head><!--${'x'.repeat(units - '<head><!----></head>'.length + extra)}--></head><p>y</p>`, e);
    assert.deepEqual(injectReaderAgent(page(0)), injectFullParse(page(0)), e);
    const { offset } = readerAgentInsertion(page(1));
    assert.equal(offset, MAX_PREFIX - units * wide + '<head>'.length * wide, e);
  }
});

test('a 32 MiB page gives 64 KiB to the parser', () => {
  const doc = parseHeadPrefix(`<p>${'x'.repeat(32 * 1024 * 1024)}`);
  const ends: number[] = [];
  const visit = (node: DefaultTreeAdapterTypes.Node) => {
    if (node.sourceCodeLocation) ends.push(node.sourceCodeLocation.endOffset);
    if ('childNodes' in node) node.childNodes.forEach(visit);
  };
  visit(doc);
  assert.equal(Math.max(...ends), MAX_PREFIX);
});

test('publishedIcon finds the head icon without parsing the large body', async () => {
  const big = Buffer.from(`<head><link rel="icon" href="/favicon.svg"></head><body>${'<p>x</p>'.repeat(512 * 1024)}</body>`); const svg = Buffer.from('<svg/>');
  const icon = await publishedIcon({ getFile: async (_id, _rel, path) => path === 'index.html' ? { contentType: 'text/html', bytes: big } : path === 'favicon.svg' ? { contentType: 'image/svg+xml', bytes: svg } : null }, { id: 'x', releaseId: 'y' }, 'https://example.test');
  assert.deepEqual(icon, { type: 'image/svg+xml', bytes: svg });
});

test('consecutive scripts and styles in head terminate and match the full parse', { timeout: 10_000 }, () => {
  const source = `<head>${'<script>a</script><style>b</style>'.repeat(1024)}</head><p>x</p>`;
  assert.deepEqual(injectReaderAgent(Buffer.from(source, 'latin1')), injectFullParse(Buffer.from(source, 'latin1')));
});

test('a head that closes beyond the window uses the defined prefix fallback', { timeout: 30_000 }, () => {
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
