import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test, type TestContext } from 'node:test';
import { compileArtifactsProfile, RADAR_ARTIFACTS_PROFILE } from '@sentropic/artifacts/mcp-core';
import { jsonExcess, maxInlineBytes, maxJsonValues } from '../server/body-admission.ts';
import { signedIn, startUploadSite } from './fixtures/upload-site.ts';
import { client } from './fixtures/v0/server-http.ts';

const mebibyte = 1024 * 1024;
const id = '11111111-1111-4111-8111-111111111111';
const count = (value: unknown): number => value !== null && typeof value === 'object'
  ? 1 + Object.values(value).reduce((sum: number, entry) => sum + count(entry), 0) : 1;
// Smallest limits that accept the text: its number of values, and of byte values.
const measure = (text: string) => {
  const raw = Buffer.from(text);
  let values = 0;
  while (jsonExcess(raw, values, Infinity)) values += 1;
  let bytes = 0;
  while (jsonExcess(raw, Infinity, bytes)) bytes += 1;
  return { values, bytes };
};

test('the count follows JSON.parse, whatever the strings hold', () => {
  for (const value of [null, 1, 'a', [], {}, [[]], [[], {}], { a: [] }, [1.5, 'a', null], { a: { b: [true, {}] }, c: 'd' },
    ['],[{},"', '\\', '\\"', '"', '[1,2,3]', '{"a":[1,2]}', '\\\\",[', '\n\t', 'é漢😀,'], { 'a,[{"\\': [{ '}]': '"' }] }]) {
    for (const text of [JSON.stringify(value), JSON.stringify(value, null, 2), ` \r\n\t${JSON.stringify(value)} `]) {
      assert.deepEqual(measure(text), { values: count(value), bytes: 0 }, text);
    }
  }
  // An unfinished string or container never reads past the end.
  for (const text of ['', '"', '"\\', '[', '{', '[1', '[1,', '[ ']) assert.ok(measure(text).values <= 2, text);
});

test('only integers from 0 to 255 at the start of a list use the byte allowance', () => {
  // The last item of a list is counted as a value: it has no comma after it.
  assert.deepEqual(measure('[0,7,42,255,1]'), { values: 2, bytes: 4 });
  assert.deepEqual(measure('[ 0 ,\n 255 , 1 ]'), { values: 2, bytes: 2 });
  for (const other of ['256', '999', '1000', '-1', '1.5', '1e2', '1E2', '0.0', '"7"', 'null', '[]', '{}']) {
    assert.deepEqual(measure(`[${other},${other},${other}]`), { values: 4, bytes: 0 }, other);
    // From the first other item on, everything counts as a value.
    assert.deepEqual(measure(`[1,2,${other},3,4]`), { values: 4, bytes: 2 }, other);
  }
  // Tiny lists around bytes: each list and its last byte are values.
  assert.deepEqual(measure('[[1],[2],[3,4],[],[5,6,7]]'), { values: 10, bytes: 3 });
  assert.deepEqual(measure('{"a":1,"b":2}'), { values: 3, bytes: 0 });
});

test('both limits are for the whole text', () => {
  const files = (total: number, file: (size: number) => string) =>
    Buffer.from(`{"files":[${Array.from({ length: 40 }, () => file(total / 40)).join(',')}]}`);
  const bytes = (size: number) => `{"bytes":[${'7,'.repeat(size)}7]}`;
  const lists = (size: number) => `{"text":[${'[],'.repeat(size)}[]]}`;
  assert.equal(jsonExcess(files(maxInlineBytes - 40, bytes)), undefined);
  assert.equal(jsonExcess(files(maxInlineBytes + 40, bytes)), 'inline_bytes_too_large');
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
  return { api, agent, published: () => published };
}
const publication = (content: string) => Buffer.from(`{"artifactId":"${id}","files":[{"path":"index.html","mimeType":"text/html",${content}}]}`);

test('more than 8 MiB of inline bytes gets the same advice from the API and the agent route', { timeout: 30_000 }, async (t) => {
  const { api, agent, published } = await publishing(t);
  for (const send of [api, agent]) {
    const refused = await send(publication(`"bytes":[${'97,'.repeat(maxInlineBytes + 1)}97]`));
    assert.equal(refused.status, 413);
    assert.deepEqual(JSON.parse(refused.body), { code: 'inline_bytes_too_large',
      message: 'Inline "bytes" are limited to 8 MiB for the whole request. ' +
        'Send binary files with a signed upload (artifacts_create_upload) or with the publication form.' });
    assert.equal(JSON.parse((await send(publication(`"text":[${'[],'.repeat(maxJsonValues)}[]]`))).body).code, 'too_many_values');
    assert.equal(published(), 0);
  }
  for (const send of [api, agent]) assert.ok((await send(publication(`"bytes":[${'97,'.repeat(mebibyte)}97]`))).status < 300);
  assert.equal(published(), 2);
  // The advice names a tool that this server offers.
  assert.ok(compileArtifactsProfile(RADAR_ARTIFACTS_PROFILE).selectedCapabilities.includes('artifacts_create_upload'));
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
  const refused = [[413, 'too_many_values'], [413, 'inline_bytes_too_large']];
  assert.deepEqual(JSON.parse(run.stdout.trim()), { answers: [...refused, ...refused], parsed: true, alive: 201 });
});
