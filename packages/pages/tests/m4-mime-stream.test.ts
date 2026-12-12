import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateFileBytes } from '@sentropic/artifacts/server/mime';
import { validatedChunks } from '../server/adapters/mime-stream.ts';

// M4 — streaming MIME validation for staged content (design r2 §4.4/§4.5,
// 192 MiB rule). The validator sees the bytes once, chunk by chunk, so it may
// not hold the file; what it must keep is the exact rejection semantics of the
// whole-buffer validator it replaces. A fixed overlap window is not equivalent:
// every unbounded repetition in the forbidden patterns can be stretched past
// any window, so the stream keeps bounded lexical state instead.

const enc = new TextEncoder();

async function* chunked(bytes: Uint8Array, size: number): AsyncIterable<Uint8Array> {
  for (let at = 0; at < bytes.byteLength; at += size) yield bytes.subarray(at, at + size);
}

async function drain(mime: string, bytes: Uint8Array, size: number): Promise<void> {
  for await (const _chunk of validatedChunks(mime, chunked(bytes, size))) { /* consume */ }
}

/** Same drain, reported as a decision so the two paths can be compared. */
async function refuses(mime: string, bytes: Uint8Array, size: number): Promise<boolean> {
  try {
    await drain(mime, bytes, size);
    return false;
  } catch {
    return true;
  }
}

function oracleRefuses(bytes: Uint8Array): boolean {
  try {
    validateFileBytes('image/svg+xml', bytes);
    return false;
  } catch {
    return true;
  }
}

const SVG_HEAD = '<svg xmlns="http://www.w3.org/2000/svg">';

/**
 * SVG documents whose forbidden pattern is stretched far past any fixed
 * overlap window, yet still matches the whole-buffer validator.
 */
const STRETCHED = [
  // `\son[a-z]+\s*=`: the letter run is unbounded.
  `${SVG_HEAD}<rect on${'a'.repeat(4000)}=alert(1)/></svg>`,
  // `\son[a-z]+\s*=`: the whitespace run is unbounded too.
  `${SVG_HEAD} on${'a'.repeat(4000)}${' '.repeat(4000)}=x</svg>`,
  // `href\s*=\s*["'](?!#)`: unbounded whitespace before the assignment.
  `${SVG_HEAD}<image href${' '.repeat(4000)}="https://evil.test/a.png"/></svg>`,
  `${SVG_HEAD}<image xlink:href${' '.repeat(4000)}="https://evil.test/a.png"/></svg>`,
  `${SVG_HEAD}<script>alert(1)</script></svg>`,
];

test('rejects forbidden SVG content however far the pattern is stretched', async () => {
  for (const document of STRETCHED) {
    const bytes = enc.encode(document);
    // The whole-buffer validator is the oracle: it refuses every fixture.
    assert.throws(() => validateFileBytes('image/svg+xml', bytes), /SVG/i, `oracle accepted ${document.slice(0, 50)}`);
    await assert.rejects(() => drain('image/svg+xml', bytes, 512),
      /SVG|script|event handler|external/i, `stream accepted ${document.slice(0, 50)}`);
  }
});

test('accepts the same SVG documents the whole-buffer validator accepts', async () => {
  const accepted = [
    `${SVG_HEAD}<rect width="10" height="10"/></svg>`,
    `${SVG_HEAD}<a href="#anchor"><text>local</text></a></svg>`,
    `${SVG_HEAD}<text href="#x">fragment only</text></svg>`,
  ];
  for (const document of accepted) {
    const bytes = enc.encode(document);
    validateFileBytes('image/svg+xml', bytes);
    // Every chunk size, so a pattern straddling a boundary is exercised.
    for (const size of [1, 3, 7, 4096]) await drain('image/svg+xml', bytes, size);
  }
  // A root element split across chunks is still found.
  await drain('image/svg+xml', enc.encode(`${SVG_HEAD}<g/></svg>`), 1);
  // A document with no root is refused by both paths.
  const noRoot = enc.encode('<g/>');
  assert.throws(() => validateFileBytes('image/svg+xml', noRoot), /root/i);
  await assert.rejects(() => drain('image/svg+xml', noRoot, 3), /root/i);
});

test('agrees with the whole-buffer validator on text and binary types', async () => {
  const html = enc.encode('<p>hello</p>');
  await drain('text/html', html, 2);
  validateFileBytes('text/html', html);
  // Invalid UTF-8 bytes: the fatal decoder must refuse them either way.
  const invalid = Uint8Array.from([0x3c, 0x70, 0x3e, 0xff, 0xfe, 0x3c]);
  assert.throws(() => validateFileBytes('text/html', invalid));
  await assert.rejects(() => drain('text/html', invalid, 2), /UTF-8/i);
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  await drain('image/png', png, 4);
  validateFileBytes('image/png', png);
  const notPng = enc.encode('not a png at all');
  assert.throws(() => validateFileBytes('image/png', notPng), /magic/i);
  await assert.rejects(() => drain('image/png', notPng, 3), /magic/i);
});

/**
 * The equivalence oracle, run both ways: whatever the whole-buffer validator
 * decides for a document, the stream must decide the same, at every chunk size.
 * The two edge cases below are the ones a hand-written automaton gets wrong.
 */
test('decides the same as the whole-buffer validator on case and boundary edges', async () => {
  const cases = [
    // `<svg[\s>]` is case-insensitive: an uppercase root is a root.
    '<SVG xmlns="http://www.w3.org/2000/svg"><g/></SVG>',
    '<SvG/>',
    // `\son[a-z]+\s*=` admits no letter between the whitespace and `=`.
    `${SVG_HEAD}<text> a on a b= c</text></svg>`,
    `${SVG_HEAD}<text>on a</text></svg>`,
    // The negative lookahead at end of input: nothing follows the quote, so
    // `(?!#)` succeeds and both paths refuse.
    `${SVG_HEAD}<image href="`,
    `${SVG_HEAD}<image xlink:href='`,
    // A quote followed by `#` is a fragment reference, accepted by both.
    `${SVG_HEAD}<a href="#x"><text>x</text></a></svg>`,
  ];
  for (const document of cases) {
    const bytes = enc.encode(document);
    const refused = await refuses('image/svg+xml', bytes, 3);
    assert.equal(refused, oracleRefuses(bytes), `stream and validator disagree on ${JSON.stringify(document)}`);
    // A one-byte stream splits every pattern at every position.
    assert.equal(await refuses('image/svg+xml', bytes, 1), refused, `chunk size changed the answer for ${JSON.stringify(document)}`);
  }
});

/**
 * Seeded differential fuzz: random documents built from the fragments the
 * forbidden patterns are made of. The oracle is the whole-buffer validator
 * itself, so any divergence is a real defect rather than a test opinion.
 */
test('matches the whole-buffer validator on generated documents', async () => {
  const fragments = [
    '<svg ', '<SVG ', '<svg>', '</svg>', '<script', '</script>', '<g/>', '<text>', '</text>',
    'on', 'a', 'b', 'load', '=', '=', ' ', ' ', '\n', '"', "'", '#', '<', '>', 'href', 'xlink:href',
    ':', 'x', 'i', 'n', 'k', 'h', 'r', 'e', 'f', 's', 'v', 'g', 'l', 'o', 'c',
  ];
  let seed = 0x5eed1234;
  const next = (bound: number): number => {
    // mulberry32: deterministic, so a failure is reproducible from the seed.
    seed = (seed + 0x6d2b79f5) | 0;
    let mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) % bound;
  };
  for (let round = 0; round < 400; round += 1) {
    let document = '';
    const parts = 1 + next(14);
    for (let part = 0; part < parts; part += 1) document += fragments[next(fragments.length)];
    const bytes = enc.encode(document);
    const expected = oracleRefuses(bytes);
    const size = 1 + next(9);
    assert.equal(await refuses('image/svg+xml', bytes, size), expected,
      `round ${round} (chunk ${size}) disagrees on ${JSON.stringify(document)}`);
  }
});
