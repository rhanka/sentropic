import assert from 'node:assert/strict';
import { test } from 'node:test';
import { injectReaderAgent, injectReaderAgentStream } from '../server/reader-agent.ts';

// M3 — the #103 injection keeps working when the HTML body is a stream. The
// streaming form must be byte-identical to the buffered form, must decide
// from a bounded head prefix (never the whole document) and must be pulled,
// not pushed, so a slow reader cannot grow the buffer.

const tag = '<script defer src="/_reader/agent.js"></script>';
const sources = [
  '<!doctype html><head><title>t</title></head><body>x</body>',
  '<head><script>const t="</head>";</script></head><p>x',
  '<!doctype html>\r\n<head><script>const text = "</head>";</script></head><p>Bonjour</p>',
  '<p>hi</p>',
  '',
  '<head><title>t</title></head',
  '<head><!--' + 'x'.repeat(70_000) + '--></head><p>y',
  '<head><title>t</title></head><body>' + '<p>x</p>'.repeat(20_000) + '</body>',
];

const collect = async (source: AsyncIterable<Uint8Array>) => {
  const chunks: Uint8Array[] = [];
  for await (const chunk of source) chunks.push(chunk);
  return Buffer.concat(chunks);
};

const chunked = (bytes: Buffer, size = 40 * 1024) => (async function* () {
  for (let offset = 0; offset < bytes.length; offset += size) yield bytes.subarray(offset, offset + size);
})();

test('streamed injection equals buffered injection byte for byte', async () => {
  for (const text of sources) {
    const bytes = Buffer.from(text, 'latin1');
    assert.deepEqual(await collect(injectReaderAgentStream(chunked(bytes))), injectReaderAgent(bytes), text.slice(0, 40));
  }
});

test('streamed injection preserves both UTF-16 byte orders', async () => {
  for (const [encoding, bom] of [['utf-16le', [0xff, 0xfe]], ['utf-16be', [0xfe, 0xff]]] as const) {
    const body = Buffer.from(sources[0], 'utf16le');
    if (encoding === 'utf-16be') body.swap16();
    const bytes = Buffer.concat([Buffer.from(bom), body]);
    assert.deepEqual(await collect(injectReaderAgentStream(chunked(bytes))), injectReaderAgent(bytes), encoding);
  }
});

test('a pathological document decides from a bounded prefix, not the whole body', async () => {
  const head = '<head><!--';
  const pathological = Buffer.from(head + 'x'.repeat(2 * 1024 * 1024) + '--></head><p>y</p>', 'latin1');
  let pulled = 0;
  const source = (async function* () {
    for (let offset = 0; offset < pathological.length; offset += 64 * 1024) {
      const chunk = pathological.subarray(offset, offset + 64 * 1024);
      pulled += chunk.byteLength;
      yield chunk;
    }
  })();
  const out: Uint8Array[] = [];
  let pulledAtFirstOutput = 0;
  for await (const chunk of injectReaderAgentStream(source)) {
    if (out.length === 0) pulledAtFirstOutput = pulled;
    out.push(chunk);
    assert.ok(chunk.byteLength <= 64 * 1024, `chunk ${chunk.byteLength}`);
  }
  assert.ok(pulledAtFirstOutput <= 1024 * 1024 + 64 * 1024, `pulled ${pulledAtFirstOutput}`);
  const received = Buffer.concat(out);
  const expected = injectReaderAgent(pathological);
  assert.equal(received.length, pathological.length + tag.length);
  assert.equal(received.indexOf(Buffer.from(tag)), expected.indexOf(Buffer.from(tag)));
  assert.deepEqual(received, expected);
});

test('a slow reader advances the source at most one chunk ahead', async () => {
  const bytes = Buffer.from('<head><title>t</title></head><body>' + '<p>x</p>'.repeat(60_000), 'latin1');
  let yielded = 0;
  let consumed = 0;
  let ahead = 0;
  const source = (async function* () {
    for (let offset = 0; offset < bytes.length; offset += 64 * 1024) {
      yielded += 1;
      ahead = Math.max(ahead, yielded - consumed);
      yield bytes.subarray(offset, offset + 64 * 1024);
    }
  })();
  for await (const chunk of injectReaderAgentStream(source)) {
    consumed += 1;
    assert.ok(chunk.byteLength <= 64 * 1024, `chunk ${chunk.byteLength}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.ok(ahead <= 2, `read-ahead ${ahead} chunks`);
});
