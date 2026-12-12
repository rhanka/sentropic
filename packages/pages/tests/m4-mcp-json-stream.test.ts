import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { ingestJsonStream, type ContentFieldSpec } from '../server/adapters/mcp-json-stream.ts';

// M4 — incremental MCP JSON ingestion through stream-json (design r2 §4.6,
// 192 MiB rule). A publication request is tokenized as it arrives: declared
// content fields are decoded incrementally into the sink, everything else is
// assembled under explicit bounds, duplicate fields are refused, and the whole
// document is validated before any publication can commit. Nothing here holds a
// document, a string value or a decoded payload.

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** Feeds the document in fixed size byte slices, so every token crosses a boundary. */
async function* slices(text: string, chunkBytes = 7): AsyncIterable<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  for (let at = 0; at < bytes.byteLength; at += chunkBytes) yield bytes.subarray(at, at + chunkBytes);
}

const FIELDS: readonly ContentFieldSpec[] = [
  { name: 'content', encoding: 'base64' },
  { name: 'html', encoding: 'utf8' },
];

type SinkCall = { field: ContentFieldSpec; bytes: Uint8Array; chunks: number; largest: number };

/** Records what the sink received, as the parser handed it over. */
function recorder() {
  const calls: SinkCall[] = [];
  const sink = async (field: ContentFieldSpec, bytes: AsyncIterable<Uint8Array>) => {
    const parts: Uint8Array[] = [];
    let largest = 0;
    for await (const chunk of bytes) {
      parts.push(chunk);
      largest = Math.max(largest, chunk.byteLength);
    }
    const whole = new Uint8Array(Buffer.concat(parts));
    calls.push({ field, bytes: whole, chunks: parts.length, largest });
    return { staged: `${field.name}:${sha(whole)}` };
  };
  return { calls, sink };
}

test('decodes a base64 content field incrementally', async () => {
  const payload = Uint8Array.from({ length: 20000 }, (_, index) => (index * 17 + 3) % 256);
  const document = JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'publish',
    params: { content: Buffer.from(payload).toString('base64'), name: 'milestone-four' } });
  const { calls, sink } = recorder();
  const result = await ingestJsonStream({ bytes: slices(document), contentFields: FIELDS, sink });
  assert.equal(calls.length, 1);
  assert.equal(sha(calls[0].bytes), sha(payload));
  assert.ok(calls[0].chunks > 1, 'the field arrived as one chunk');
  // ordinary parameters survive the tokenizer untouched
  assert.deepEqual(result.document, { jsonrpc: '2.0', id: 4, method: 'publish',
    params: { name: 'milestone-four' } });
  assert.deepEqual(result.staged, [{ staged: `content:${sha(payload)}` }]);
});

test('preserves a code point split across parser chunks', async () => {
  const html = '<p>héllo 😀 世界</p>';
  const document = JSON.stringify({ params: { html, name: 'x' } });
  const { calls, sink } = recorder();
  await ingestJsonStream({ bytes: slices(document, 1), contentFields: FIELDS, sink });
  assert.equal(new TextDecoder().decode(calls[0].bytes), html);
});

test('field ordering does not alter the ingested result', async () => {
  const base64 = Buffer.from('ordered').toString('base64');
  const first = JSON.stringify({ params: { content: base64, html: '<i>a</i>', name: 'n' } });
  const second = JSON.stringify({ params: { name: 'n', html: '<i>a</i>', content: base64 } });
  const one = recorder();
  const two = recorder();
  const a = await ingestJsonStream({ bytes: slices(first), contentFields: FIELDS, sink: one.sink });
  const b = await ingestJsonStream({ bytes: slices(second), contentFields: FIELDS, sink: two.sink });
  assert.deepEqual(a.document, b.document);
  // Staged results mirror document order by design, so what must match is the
  // set of staged references, field for field.
  const key = (value: { staged: string }) => value.staged;
  assert.deepEqual(a.staged.map(key).sort(), b.staged.map(key).sort());
  assert.deepEqual(one.calls.map((call) => sha(call.bytes)).sort(), two.calls.map((call) => sha(call.bytes)).sort());
});

test('refuses an ambiguous duplicate field', async () => {
  const document = '{"params":{"html":"a","html":"b"}}';
  const { sink } = recorder();
  await assert.rejects(() => ingestJsonStream({ bytes: slices(document), contentFields: FIELDS, sink }),
    /duplicate/i);
});

test('refuses a document that is not one complete JSON value', async () => {
  const { sink } = recorder();
  await assert.rejects(() => ingestJsonStream({ bytes: slices('{"params":{"html":"a"}'), contentFields: FIELDS, sink }),
    /incomplete|unexpected end|invalid/i);
  await assert.rejects(() => ingestJsonStream({ bytes: slices('{"params":{}} trailing'), contentFields: FIELDS, sink }),
    /trailing|invalid/i);
});

test('bounds metadata size, key length and nesting depth', async () => {
  const { sink } = recorder();
  const wide = JSON.stringify({ params: { note: 'x'.repeat(5000) } });
  await assert.rejects(() => ingestJsonStream({ bytes: slices(wide), contentFields: FIELDS, sink,
    limits: { maxMetadataChars: 1000 } }), /metadata|bound/i);
  const longKey = JSON.stringify({ params: { ['k'.repeat(600)]: 'v' } });
  await assert.rejects(() => ingestJsonStream({ bytes: slices(longKey), contentFields: FIELDS, sink,
    limits: { maxKeyChars: 64 } }), /key/i);
  let deep = '"x"';
  for (let level = 0; level < 40; level += 1) deep = `[${deep}]`;
  await assert.rejects(() => ingestJsonStream({ bytes: slices(`{"params":${deep}}`), contentFields: FIELDS, sink,
    limits: { maxDepth: 8 } }), /depth|nested/i);
});

test('refuses a content field the sink did not consume whole', async () => {
  const document = JSON.stringify({ params: { content: Buffer.from('abandoned').toString('base64') } });
  await assert.rejects(() => ingestJsonStream({ bytes: slices(document), contentFields: FIELDS,
    sink: async () => ({ staged: 'ignored' }) }), /consumed|abandoned|whole/i);
});
