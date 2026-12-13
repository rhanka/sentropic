import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { claimStagedIndex } from '../server/adapters/json-token-walker.ts';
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

test('enforces the default bounds when a limit is omitted or left undefined', async () => {
  const { sink } = recorder();
  // No limits at all: the walker's own defaults must still apply.
  let deep = '"x"';
  for (let level = 0; level < 40; level += 1) deep = `[${deep}]`;
  await assert.rejects(() => ingestJsonStream({ bytes: slices(`{"params":${deep}}`), contentFields: FIELDS, sink }),
    /depth|nested/i);
  const longKey = JSON.stringify({ params: { ['k'.repeat(600)]: 'v' } });
  await assert.rejects(() => ingestJsonStream({ bytes: slices(longKey), contentFields: FIELDS, sink }), /key/i);
  const wide = JSON.stringify({ params: { note: 'x'.repeat(200_000) } });
  await assert.rejects(() => ingestJsonStream({ bytes: slices(wide), contentFields: FIELDS, sink }), /metadata|bound/i);
  // Partially specified limits: the omitted fields keep their default.
  await assert.rejects(() => ingestJsonStream({ bytes: slices(longKey), contentFields: FIELDS, sink,
    limits: { maxDepth: 64 } }), /key/i);
  await assert.rejects(() => ingestJsonStream({ bytes: slices(`{"params":${deep}}`), contentFields: FIELDS, sink,
    limits: { maxKeyChars: 1024, maxMetadataChars: 1024 * 1024 } }), /depth|nested/i);
  // Explicitly undefined properties are the same as omitted ones.
  await assert.rejects(() => ingestJsonStream({ bytes: slices(longKey), contentFields: FIELDS, sink,
    limits: { maxDepth: undefined, maxKeyChars: undefined, maxMetadataChars: 1024 * 1024 } }), /key/i);
});

test('counts literals, containers and structural tokens against the metadata bound', async () => {
  const { sink } = recorder();
  // Every token is metadata: a document of many small literals and empty
  // containers costs more than a document of one long string of the same
  // character length, so a token bound has to be enforced independently.
  const many = JSON.stringify({ params: { values: Array.from({ length: 4000 }, () => null) } });
  await assert.rejects(() => ingestJsonStream({ bytes: slices(many), contentFields: FIELDS, sink,
    limits: { maxMetadataChars: 10_000_000, maxTokens: 2000 } }), /token|complexity|bound/i);
  // Collection cardinality is bounded on its own, whatever the byte size.
  await assert.rejects(() => ingestJsonStream({ bytes: slices(many), contentFields: FIELDS, sink,
    limits: { maxMetadataChars: 10_000_000, maxArrayItems: 1000 } }), /item|cardinalit|bound|collection/i);
});

test('bounds numeric token length, including streamed byte-array numbers', async () => {
  const { sink } = recorder();
  const long = `{"params":{"n":1${'0'.repeat(500)}}}`;
  await assert.rejects(() => ingestJsonStream({ bytes: slices(long), contentFields: FIELDS, sink,
    limits: { maxNumberChars: 32, maxMetadataChars: 10_000_000 } }), /number|digit|bound/i);
  // A byte array is content, but each number is still a token with a lexical
  // length; the number bound applies where the array bound does not.
  const array = `{"params":{"blob":[${Array.from({ length: 8 }, () => '1'.repeat(9)).join(',')}]}}`;
  await assert.rejects(() => ingestJsonStream({ bytes: slices(array), contentFields: FIELDS, sink,
    limits: { maxNumberChars: 3, maxMetadataChars: 10_000_000 } }), /number|digit|bound/i);
});

test('bounds the number of staged fields in one document', async () => {
  const { sink } = recorder();
  // Three declared content fields, two allowed.
  const many = JSON.stringify({ params: { a: { html: '1' }, b: { html: '2' }, c: { html: '3' } } });
  await assert.rejects(() => ingestJsonStream({ bytes: slices(many), contentFields: FIELDS, sink,
    limits: { maxStagedFields: 2 } }), /staged field|field count|bound/i);
  // Two are within the bound.
  const two = JSON.stringify({ params: { a: { html: '1' }, b: { html: '2' } } });
  const within = recorder();
  await ingestJsonStream({ bytes: slices(two), contentFields: FIELDS, sink: within.sink,
    limits: { maxStagedFields: 2 } });
  assert.equal(within.calls.length, 2);
});

test('keeps JSON own-property semantics for special property names', async () => {
  const { sink } = recorder();
  const document = '{"params":{"__proto__":{"polluted":true},"constructor":"c","toString":"t"}}';
  const result = await ingestJsonStream({ bytes: slices(document), contentFields: FIELDS, sink });
  const params = (result.document as { params: Record<string, unknown> }).params;
  assert.ok(Object.prototype.hasOwnProperty.call(params, '__proto__'), '__proto__ is not an own property');
  assert.deepEqual(Object.getOwnPropertyDescriptor(params, '__proto__')?.value, { polluted: true });
  assert.equal(({} as { polluted?: unknown }).polluted, undefined, 'the walker polluted Object.prototype');
  assert.equal(params.constructor, 'c');
  assert.equal(params.toString, 't');
});

test('propagates a source failure instead of reporting a truncated document', async () => {
  const { sink } = recorder();
  async function* broken() {
    yield new TextEncoder().encode('{"params":{"html":"abc"}');
    throw new Error('socket hang up');
  }
  await assert.rejects(() => ingestJsonStream({ bytes: broken(), contentFields: FIELDS, sink }), /socket hang up/);
});

test('cancels upstream consumption when the document is refused', async () => {
  let pulled = 0;
  let closed = false;
  async function* deep() {
    try {
      yield new TextEncoder().encode('{"a":');
      for (let level = 0; level < 40; level += 1) {
        pulled += 1;
        yield new TextEncoder().encode('[');
      }
    } finally {
      closed = true;
    }
  }
  const { sink } = recorder();
  await assert.rejects(() => ingestJsonStream({ bytes: deep(), contentFields: FIELDS, sink,
    limits: { maxDepth: 8 } }), /depth|nested/i);
  // The source is cancelled, not drained: `Readable.from` may read ahead by its
  // own high-water mark, but the remaining chunks are never pulled.
  assert.ok(pulled < 40, `the walker drained the source after refusal (pulled ${pulled})`);
  assert.equal(closed, true, 'the upstream source was never cancelled');
});

test('refuses a content field the sink did not consume whole', async () => {
  const document = JSON.stringify({ params: { content: Buffer.from('abandoned').toString('base64') } });
  await assert.rejects(() => ingestJsonStream({ bytes: slices(document), contentFields: FIELDS,
    sink: async () => ({ staged: 'ignored' }) }), /consumed|abandoned|whole/i);
});

test('counts streamed byte arrays as content, never as metadata tokens', async () => {
  // N1: a byte array is content. Charging its tokens to the metadata budget
  // would refuse roughly 65 KiB of a 4 MiB allowance, so the two accountings
  // are kept apart: the array is bounded by the content budget, the document
  // around it by the metadata one.
  const payload = Uint8Array.from({ length: 300_000 }, (_, index) => index % 256);
  const fields: readonly ContentFieldSpec[] = [...FIELDS, { name: 'blob', encoding: 'byteArray' }];
  const document = JSON.stringify({ params: { blob: Array.from(payload), name: 'big' } });
  const { calls, sink } = recorder();
  const result = await ingestJsonStream({ bytes: slices(document, 64 * 1024), contentFields: fields, sink });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].bytes.byteLength, payload.byteLength);
  assert.equal(sha(calls[0].bytes), sha(payload));
  assert.deepEqual(result.document, { params: { name: 'big' } });
  // The metadata budget keeps applying around the array: a streamed content
  // field never buys the rest of the document an exemption.
  const wide = JSON.stringify({ params: { blob: [7, 7, 7], note: 'x'.repeat(200_000) } });
  await assert.rejects(() => ingestJsonStream({ bytes: slices(wide, 64 * 1024), contentFields: fields,
    sink, limits: { maxMetadataChars: 1000 } }), /metadata|bound/i);
});

test('issues each staged index at most once across streamed fields (R4)', async () => {
  // Exact-once staged accounting starts in the walker: every streamed field
  // carries a distinct placeholder index, in encounter order, so no staged
  // reference can be consumed twice downstream.
  const document = JSON.stringify({ params: {
    first: { content: Buffer.from('one').toString('base64') },
    second: { html: '<p>two</p>' },
    third: { content: Buffer.from('three').toString('base64') } } });
  const { calls, sink } = recorder();
  const result = await ingestJsonStream({ bytes: slices(document), contentFields: FIELDS,
    sink, placeholders: true });
  assert.equal(calls.length, 3);
  assert.equal(result.staged.length, 3);
  const documentRecord = result.document as { params: Record<string, Record<string, { $staged: number }>> };
  const indices = [documentRecord.params.first!.content, documentRecord.params.second!.html,
    documentRecord.params.third!.content].map((marker) => marker.$staged);
  assert.deepEqual(indices, [0, 1, 2], 'staged indices are issued exactly once, in order');
  assert.equal(new Set(indices).size, indices.length, 'no staged index is ever issued twice');
});

test('rejects duplicate staged indices in the walker (R4)', () => {
  const issued = new Set<number>();
  assert.equal(claimStagedIndex(issued, 0, 8), 0);
  assert.throws(() => claimStagedIndex(issued, 0, 8), /duplicate staged index 0/i);
});
