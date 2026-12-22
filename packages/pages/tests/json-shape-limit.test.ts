import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test, type TestContext } from 'node:test';
import { jsonExcess, maxInlineBytes, maxJsonValues, maxTextBytes } from '../server/body-admission.ts';
import { signedIn, startUploadSite } from './fixtures/upload-site.ts';
import { client, sameOrigin, site } from './fixtures/v0/server-http.ts';

const id = '11111111-1111-4111-8111-111111111111';
const total = (value: object, of: (entry: unknown) => number) => Object.values(value).reduce((sum: number, entry) => sum + of(entry), 0);
const count = (value: unknown): number => value !== null && typeof value === 'object' ? 1 + total(value, count) : 1;
// Bytes of text of a value, the names of its fields included.
const textOf = (value: unknown): number => typeof value === 'string' ? Buffer.byteLength(value)
  : value === null || typeof value !== 'object' ? 0
    : total(value, textOf) + (Array.isArray(value) ? 0 : total(Object.keys(value), textOf));
// Smallest limits that accept the JSON: its number of values, bytes of text and byte values.
const measure = (json: string) => {
  const raw = Buffer.from(json);
  const smallest = (excess: (limit: number) => string | undefined) => {
    let limit = 0;
    while (excess(limit)) limit += 1;
    return limit;
  };
  return {
    values: smallest((limit) => jsonExcess(raw, limit, Infinity, Infinity)),
    text: smallest((limit) => jsonExcess(raw, Infinity, limit, Infinity)),
    bytes: smallest((limit) => jsonExcess(raw, Infinity, Infinity, limit)),
  };
};

test('the count follows JSON.parse, whatever the strings hold', () => {
  for (const value of [null, 1, 'a', [], {}, [[]], [[], {}], { a: [] }, [1.5, 'a', null], { a: { b: [true, {}] }, c: 'd' },
    ['],[{},"', '\\', '\\"', '"', '[1,2,3]', '{"a":[1,2]}', '\\\\",[', '\n\t', 'é漢😀,'], { 'a,[{"\\': [{ '}]': '"' }] }]) {
    for (const json of [JSON.stringify(value), JSON.stringify(value, null, 2), ` \r\n\t${JSON.stringify(value)} `]) {
      assert.deepEqual(measure(json), { values: count(value), text: textOf(value), bytes: 0 }, json);
    }
  }
  // A character counts the same as itself or as an escape, so that the limit does not depend on the client's encoder.
  for (const [escaped, bytes] of [['\\u0061', 1], ['\\u007f', 1], ['\\u0080', 2], ['\\u00e9', 2], ['\\u07FF', 2], ['\\u0800', 3], ['\\u6f22', 3],
    ['\\ud83d\\ude00', 4], ['\\uD83D\\uDE00a', 5], ['\\ud83d', 3], ['\\ud83da\\ude00', 7], ['\\ude00\\ud83d', 6], ['\\ud83d\\ud83d\\ude00', 7],
    ['\\\\u0061', 6]] as const) {
    assert.equal(measure(`"${escaped}"`).text, bytes, escaped);
    assert.equal(textOf(JSON.parse(`"${escaped}"`)), bytes, escaped);
  }
  // Malformed escapes never read past the end either.
  for (const json of ['"\\u', '"\\u00', '"\\u00"', '"\\uzzzz"']) assert.ok(measure(json).values <= 2, json);
  // An unfinished string or container never reads past the end.
  for (const json of ['', '"', '"\\', '[', '{', '[1', '[1,', '[ ']) assert.ok(measure(json).values <= 2, json);
});

test('only integers from 0 to 255 at the start of a list use the byte allowance', () => {
  // The last item of a list is counted as a value: it has no comma after it.
  assert.deepEqual(measure('[0,7,42,255,1]'), { values: 2, text: 0, bytes: 4 });
  assert.deepEqual(measure('[ 0 ,\n 255 , 1 ]'), { values: 2, text: 0, bytes: 2 });
  for (const other of ['256', '999', '1000', '-1', '1.5', '1e2', '1E2', '0.0', '"7"', 'null', '[]', '{}']) {
    const text = other === '"7"' ? 1 : 0;
    assert.deepEqual(measure(`[${other},${other},${other}]`), { values: 4, text: 3 * text, bytes: 0 }, other);
    // From the first other item on, everything counts as a value.
    assert.deepEqual(measure(`[1,2,${other},3,4]`), { values: 4, text, bytes: 2 }, other);
  }
  // Tiny lists around bytes: each list and its last byte are values.
  assert.deepEqual(measure('[[1],[2],[3,4],[],[5,6,7]]'), { values: 10, text: 0, bytes: 3 });
  assert.deepEqual(measure('{"a":1,"b":2}'), { values: 3, text: 2, bytes: 0 });
});

test('every limit is for the whole request, and text and bytes share one budget', () => {
  const files = (size: number, file: (size: number) => string) =>
    Buffer.from(`{"files":[${Array.from({ length: 40 }, () => file(size / 40)).join(',')}]}`);
  const text = (size: number) => `"${'a'.repeat(size)}"`;
  const bytes = (size: number) => `[${'7,'.repeat(size)}7]`;
  const lists = (size: number) => `[${'[],'.repeat(size)}[]]`;
  // Room for the word "files", and for 40 equal parts.
  assert.equal(jsonExcess(files(maxTextBytes - 48, text)), undefined);
  assert.equal(jsonExcess(files(maxTextBytes + 32, text)), 'json_content_too_large');
  assert.equal(jsonExcess(files(maxInlineBytes - 64, bytes)), undefined);
  assert.equal(jsonExcess(files(maxInlineBytes + 64, bytes)), 'json_content_too_large');
  const both = (size: number) => `${text(size)},${bytes(size * maxInlineBytes / maxTextBytes)}`;
  assert.equal(jsonExcess(files(maxTextBytes / 2 - 128, both)), undefined);
  assert.equal(jsonExcess(files(maxTextBytes / 2 + 128, both)), 'json_content_too_large');
  assert.equal(jsonExcess(files(maxJsonValues - 400, lists)), undefined);
  assert.equal(jsonExcess(files(maxJsonValues, lists)), 'too_many_values');
});

async function publishing(t: TestContext) {
  let published = 0;
  const upload = await startUploadSite(async () => { published += 1; });
  t.after(upload.close);
  const call = client(upload.port);
  const api = (body: Buffer) => call('/api/artifacts_publish', { method: 'POST', body,
    headers: { ...signedIn, 'Content-Type': 'application/json' } });
  const agent = (body: Buffer) => call('/api/v1/mcp/apps/pages', { method: 'POST', headers: { ...signedIn, 'Content-Type': 'application/json' },
    body: Buffer.concat([Buffer.from('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"artifacts_publish","arguments":'),
      body, Buffer.from('}}')]) });
  const form = (body: Buffer) => call('/upload/publish?title=Large', { method: 'POST', body,
    headers: { ...signedIn, ...sameOrigin(site), 'Content-Type': 'text/html' } });
  return { api, agent, form, published: () => published };
}
const publication = (content: string) => Buffer.from(`{"artifactId":"${id}","files":[{"path":"index.html","mimeType":"text/html",${content}}]}`);

test('both sides of each content limit, with the same advice from the API and the agent route', { timeout: 30_000 }, async (t) => {
  const { api, agent, form, published } = await publishing(t);
  const text = (size: number) => publication(`"text":"${'a'.repeat(size)}"`);
  const bytes = (size: number) => publication(`"bytes":[${'97,'.repeat(size)}97]`);
  // The other fields of a publication take less than 1 KiB of text.
  const room = 1024;
  let accepted = 0;
  for (const send of [api, agent]) {
    for (const large of [text(maxTextBytes), bytes(maxInlineBytes)]) {
      const refused = await send(large);
      assert.equal(refused.status, 413);
      assert.deepEqual(JSON.parse(refused.body), { code: 'json_content_too_large',
        message: `A JSON publication holds at most ${maxTextBytes / 2 ** 20} MiB of text or ${maxInlineBytes / 2 ** 20} MiB of inline "bytes", ` +
          'for all its files. Send larger content with a signed upload (artifacts_create_upload) or with the publication form.' });
    }
    assert.equal(JSON.parse((await send(publication(`"text":[${'[],'.repeat(maxJsonValues)}[]]`))).body).code, 'too_many_values');
    assert.equal(published(), accepted);
    for (const small of [text(maxTextBytes - room), bytes(maxInlineBytes - room)]) {
      assert.ok((await send(small)).status < 300);
      accepted += 1;
      assert.equal(published(), accepted);
    }
  }
  // The form keeps its own limit: the content refused above passes there.
  assert.equal((await form(Buffer.alloc(2 * maxTextBytes, '<p>large</p>'))).status, 201);
  assert.equal(published(), accepted + 1);
});

test('64 MiB of tiny lists or of small numbers are refused before JSON.parse, and a process of 448 MB lives', { timeout: 60_000 }, () => {
  // Without the count, the lists end this process and the numbers take 1 GiB.
  const child = `
    const { startUploadSite, signedIn } = await import(${JSON.stringify(new URL('./fixtures/upload-site.ts', import.meta.url).href)});
    const { client } = await import(${JSON.stringify(new URL('./fixtures/v0/server-http.ts', import.meta.url).href)});
    const parse = JSON.parse;
    let parsed = 0;
    JSON.parse = (text, ...rest) => { parsed = Math.max(parsed, text.length); return parse(text, ...rest); };
    const upload = await startUploadSite(async () => {});
    const call = client(upload.port);
    const answers = [];
    for (const path of ['/api/artifacts_publish', '/api/v1/mcp/apps/pages']) for (const [open, item] of [['{"files":[', '[],'], ['{"bytes":[', '1,']]) {
      const body = Buffer.alloc(64 * 1024 * 1024, item);
      body.write(open);
      const { status, body: text } = await call(path, { method: 'POST', headers: { ...signedIn, 'Content-Type': 'application/json' }, body });
      answers.push([status, parse(text).code]);
    }
    const small = await call('/api/artifacts_publish', { method: 'POST', headers: signedIn,
      body: JSON.stringify({ artifactId: '${id}', files: [] }) });
    console.log(JSON.stringify({ answers, parsed: parsed < 1024, alive: small.status }));
    await upload.close();`;
  const run = spawnSync(process.execPath, ['--max-old-space-size=448', '--input-type=module', '-e', child], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const refused = [[413, 'too_many_values'], [413, 'json_content_too_large']];
  assert.deepEqual(JSON.parse(run.stdout.trim()), { answers: [...refused, ...refused], parsed: true, alive: 201 });
});
