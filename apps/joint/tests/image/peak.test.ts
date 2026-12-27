import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { crc32 } from 'node:zlib';
import { prepareSlowDownloads } from './fixtures/slow-downloads.ts';
import { call, comment, fromPages, functions, pagesHeap, ports, publish, startStack } from './fixtures/stack.ts';
import { watchTerminal } from './fixtures/terminal.ts';

const { maxInlineBytes, maxJsonValues, maxTextBytes, maxWaiting, maxWaitingBytesPerOwner, maxWaitingPerOwner } = await import(fromPages.resolve('/srv/pages/server/body-admission.ts'));
const { site, sameOrigin } = await import(fromPages.resolve('/srv/pages/tests/fixtures/v0/server-http.ts'));
const mebibyte = 1024 * 1024;
const rounds = 2;
const status = () => readFileSync('/proc/1/status', 'utf8');
const memoryMb = (name: string) => Math.round(Number(new RegExp(`^${name}:\\s+(\\d+) kB$`, 'mu').exec(status())![1]) / 1024);
const memory = () => `${memoryMb('VmRSS')} MiB resident, ${memoryMb('RssAnon')} MiB private (anonymous RSS)`;

/** A ZIP of plain entries, at the 64 MiB limit of the form. The first bytes make its content new. */
function zip(files: [string, Buffer][]) {
  const parts: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [name, data] of files) {
    // Version, flags, method, time, date, CRC, sizes, length of the name, no extra field.
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(0x21, 8);
    common.writeUInt32LE(crc32(data), 10);
    common.writeUInt32LE(data.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(name.length, 22);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(0o100644 * 0x10000, 6);
    tail.writeUInt32LE(offset, 10);
    directory.push(Buffer.from('PK\x01\x02\x14\x03', 'latin1'), common, tail, Buffer.from(name));
    parts.push(Buffer.from('PK\x03\x04', 'latin1'), common, Buffer.from(name), data);
    offset += 30 + name.length + data.length;
  }
  const end = Buffer.alloc(18);
  end.writeUInt16LE(files.length, 4);
  end.writeUInt16LE(files.length, 6);
  end.writeUInt32LE(directory.reduce((sum, part) => sum + part.length, 0), 8);
  end.writeUInt32LE(offset, 12);
  return Buffer.concat([...parts, ...directory, Buffer.from('PK\x05\x06', 'latin1'), end]);
}
const large = (size: number) => { const data = Buffer.alloc(size, 0x61); data.write(randomUUID()); return data; };

const withTerminal = Boolean(process.env.JOINT_TERMINAL);
const terminalCheck = withTerminal ? 'the Remote terminal still answers and ' : '';
test(`slow downloads and two uploads at the limit: ${terminalCheck}the peak stays under the limit of the pod`, async (t) => {
  const enabled = process.env.JOINT_FUNCTIONS;
  assert.ok(enabled, 'the gate must supply JOINT_FUNCTIONS');
  const serving = Object.fromEntries(enabled.split(',').sort().map((name) => [name, 'serving 0']));
  const memoryLimitMib = Number(process.env.JOINT_IMAGE_MEMORY_MIB);
  assert.ok(Number.isSafeInteger(memoryLimitMib) && memoryLimitMib > 0, 'the gate must supply the container memory limit in MiB');
  for (let attempt = 0; attempt < 60 && JSON.stringify(await functions().catch(() => null)) !== JSON.stringify(serving); attempt += 1) await delay(500);
  const session = await startStack(t);
  const terminal = withTerminal ? await watchTerminal(t) : undefined;
  /** `until`: the last byte leaves only then, so that the request keeps the place for large bodies. */
  const send = (path: string, type: string, body: Buffer, { cookie = session.session, until }: { cookie?: string; until?: Promise<void> } = {}) => new Promise<{ status: number; retryAfter?: string; body: string }>((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port: ports.pages, path, method: 'POST', agent: false, headers: {
      Host: new URL(site).host, ...sameOrigin(site), Cookie: cookie, 'Content-Type': type, 'Content-Length': body.length } }, (res) => {
      res.toArray().then((chunks) => resolve({ status: res.statusCode!, retryAfter: res.headers['retry-after'],
        body: Buffer.concat(chunks).toString() }), reject);
    });
    req.on('error', reject);
    if (!until) return void req.end(body);
    req.write(body.subarray(0, -1));
    void until.then(() => req.end(body.subarray(-1)));
  });
  const api = async (tool: string, args: object | Buffer) => {
    const answer = await send(`/api/${tool}`, 'application/json', Buffer.isBuffer(args) ? args : Buffer.from(JSON.stringify(args)));
    const json = JSON.parse(answer.body);
    return { ...answer, json: json.output ?? json };
  };
  const newArtifact = async () => {
    const { status: code, json } = await api('artifacts_ensure', { bindingName: randomUUID(), title: 'Peak', idempotencyKey: randomUUID() });
    assert.ok(code < 300, JSON.stringify(json));
    return json.artifactId as string;
  };
  const publication = async (content: Buffer[]) => {
    const files = content.flatMap((part, index) => [Buffer.from(`${index ? ',' : ''}{"path":"${index || 'index'}.html","mimeType":"text/html",`), part, Buffer.from('}')]);
    const body = Buffer.concat([Buffer.from(`{"artifactId":"${await newArtifact()}","expectedCurrentReleaseId":null,"idempotencyKey":"${randomUUID()}","files":[`),
      ...files, Buffer.from(']}')]);
    return (until?: Promise<void>) => send('/api/artifacts_publish', 'application/json', body, { until });
  };
  const room = 4096; // the paths and names around the content
  const uploads = {
    zip: async () => {
      const body = zip([['index.html', Buffer.from('<h1>Peak</h1>')], ['a.css', large(32 * mebibyte - room)], ['b.css', large(32 * mebibyte - room)]]);
      return () => send('/upload/publish?title=Peak', 'application/zip', body);
    },
    text: () => publication(Array.from({ length: 40 }, () =>
      Buffer.concat([Buffer.from('"text":"'), large(Math.floor((maxTextBytes - room) / 40)), Buffer.from('"')]))),
    bytes: () => publication([Buffer.concat([Buffer.from('"bytes":['), Buffer.alloc((maxInlineBytes - room) * 3, '97,'), Buffer.from(`${Date.now() % 10}]`)])]),
  };

  const downloads = await prepareSlowDownloads(t, session, async (cookie, files) => {
    const published = await send('/upload/publish?title=Peak+downloads', 'application/zip', zip(files), { cookie });
    assert.equal(published.status, 201, published.body);
    return JSON.parse(published.body).artifactId as string;
  }, memory);
  const commentPage = await publish(session, 'Comments during slow downloads');
  t.diagnostic(`at rest before the workload: ${memory()}`);

  // The part that the kernel cannot take back, read between two highs of the whole.
  let privateMb = 0;
  let privatePeakMb = 0;
  const sampler = setInterval(() => {
    privateMb = Math.max(privateMb, memoryMb('RssAnon'));
    privatePeakMb = Math.max(privatePeakMb, privateMb);
  }, 20);
  t.after(() => clearInterval(sampler));

  // The heap of Pages, garbage included: the program ends its thread above a bound.
  let heapMb = 0;
  const heapSampler = setInterval(() => { void pagesHeap().then(({ usedMb }) => { heapMb = Math.max(heapMb, usedMb); }, () => undefined); }, 25);
  t.after(() => clearInterval(heapSampler));

  // How long Pages answers nobody. PostgreSQL ends a transaction of the comments that stays idle for 1 s.
  let slowest = 0;
  const probe = setInterval(() => {
    const started = performance.now();
    void call('/healthz').catch(() => undefined).then(() => { slowest = Math.max(slowest, Math.round(performance.now() - started)); });
  }, 50);
  t.after(() => clearInterval(probe));

  await downloads.fill();

  // Small pages and their comments go on meanwhile.
  const checks: (() => Promise<void>)[] = [];
  let conflicts = 0;
  let uploading = true;
  const visitor = (async () => {
    for (; uploading; await delay(200)) {
      // The reader's places are occupied. Publishing and commenting still use the main site.
      const published = await send('/upload/publish?title=Peak', 'text/html', Buffer.from(`<p>page ${checks.length}</p>`));
      assert.equal(published.status, 201, published.body);
      // Pages may answer 503 while it reads a large publication: four more tries, later and later.
      let tries = 0;
      checks.push(await comment(session, commentPage, `comment ${checks.length}`, async () => { conflicts += 1; await delay(500 * tries++); }));
    }
  })();
  visitor.catch(() => undefined);
  let refusals = 0;
  try {
    for (let round = 0; round < rounds; round += 1) {
      for (const pair of [['zip', 'zip'], ['text', 'text'], ['bytes', 'bytes'], ['zip', 'text']] as const) {
        const label = `round ${round + 1}, ${pair.join(' and ')}`;
        await downloads.during(label, async () => {
          const [first, second] = [await uploads[pair[0]](), await uploads[pair[1]]()];
          heapMb = 0;
          slowest = 0;
          const answers = await Promise.all([first(), second()]);
          // One place: the other upload is told to come back, and then passes.
          assert.deepEqual(answers.map(({ status: code }) => code).toSorted(), [201, 503], `${label}: ${answers.map(({ body }) => body.slice(0, 200)).join(' | ')}`);
          const busy = answers.findIndex(({ status: code }) => code === 503);
          assert.deepEqual([JSON.parse(answers[busy]!.body).code, answers[busy]!.retryAfter], ['upload_busy', '5'], label);
          refusals += 1;
          const again = await [first, second][busy]!();
          assert.equal(again.status, 201, `${label}, second try: ${again.body.slice(0, 200)}`);
          assert.deepEqual(await functions(), serving, label);
          t.diagnostic(`${label}: ${memory()}; peak ${memoryMb('VmHWM')} MiB resident, ${privateMb} MiB private; ${heapMb} MB of heap at most; Pages answered after ${slowest} ms at most`);
        });
      }
    }
  } finally {
    uploading = false;
    await visitor;
  }

  // Content above the JSON limit still passes with a signed upload.
  const image = large(2 * maxTextBytes);
  image.write('89504e470d0a1a0a', 'hex'); // the storage checks the first bytes of a PNG
  const artifactId = await newArtifact();
  const created = await api('artifacts_create_upload', { artifactId, mimeType: 'image/png', maxSize: image.length });
  assert.equal(created.status, 201, created.body);
  const { uploadId, uploadUrl, requiredHeaders } = created.json;
  assert.equal((await fetch(uploadUrl, { method: 'PUT', headers: requiredHeaders, body: image })).status, 200);
  const committed = await api('artifacts_commit_upload', { artifactId, uploadId, path: 'large.png', mimeType: 'image/png',
    digest: `sha256:${createHash('sha256').update(image).digest('hex')}`, size: image.length, idempotencyKey: randomUUID() });
  assert.equal(committed.status, 201, committed.body);
  const signed = await api('artifacts_publish_bundle', { artifactId, expectedCurrentReleaseId: null, idempotencyKey: randomUUID(),
    files: [{ path: 'index.html', mimeType: 'text/html', text: '<img src="large.png">' }], assets: [{ path: 'large.png', uploadId }] });
  assert.equal(signed.status, 201, signed.body);

  // The line at its bounds, in number and in weight: each request holds the bytes of its JSON, while the
  // largest text sends its last byte, is parsed and is stored.
  const accounts = await Promise.all(Array.from({ length: maxWaiting / maxWaitingPerOwner }, (_, index) => session.signIn(`waiting${index}`)));
  const edit = (content: string) => Buffer.from(`{"artifactId":"${randomUUID()}","expectedCurrentReleaseId":"${randomUUID()}","idempotencyKey":"${randomUUID()}","edits":[${content}]}`);
  const share = maxWaitingBytesPerOwner / maxWaitingPerOwner - 200; // without the ids
  // The heaviest once parsed: small objects that all have another field name.
  const objects = (count: number) => Array.from({ length: count }, (_, index) => `{"${index.toString(36).padStart(3, '0')}":1}`).join();
  // As many as one JSON may hold: an object and its number are two values.
  const heavy = objects(maxJsonValues / 2 - 100);
  for (const { shape, content, sent, accepted } of [
    { shape: 'one long text', content: `"${'a'.repeat(share - 2)}"`, sent: maxWaitingPerOwner + 1, accepted: maxWaitingPerOwner },
    { shape: 'many objects', content: objects(Math.floor(share / 11)), sent: maxWaitingPerOwner + 1, accepted: maxWaitingPerOwner },
    // Parsed, 32 of these weigh about 240 MB of heap: they must not be held as objects, even before the line refuses them.
    { shape: 'many objects in heavy requests', content: heavy, sent: maxWaitingPerOwner, accepted: Math.floor(maxWaitingBytesPerOwner / edit(heavy).length) },
  ]) {
    await downloads.during(`waiting line, ${shape}`, async () => {
      const [publishText, notZip] = [await uploads.text(), Buffer.from('PK')];
      let sendLastByte = () => {};
      const lastByte = new Promise<void>((resolve) => { sendLastByte = resolve; });
      let over = false;
      const start = () => {
        over = false;
        const sending = publishText(lastByte);
        void sending.catch(() => undefined).then(() => { over = true; });
        return sending;
      };
      let publishing = start();
      // The ZIP takes the place for a moment when it comes before the text, which is then refused: the text comes again.
      for (await delay(200); (await send('/upload/publish?title=Peak', 'application/zip', notZip)).status !== 503; await delay(200)) if (over) publishing = start();
      privateMb = 0;
      heapMb = 0;
      let answered = 0;
      const waiting = accounts.flatMap((cookie) => Array.from({ length: sent }, () =>
        send('/api/artifacts_publish', 'application/json', edit(content), { cookie }).finally(() => { answered += 1; })));
      // Those above the bound of their account are refused at once: the line is then full.
      const refused = accounts.length * (sent - accepted);
      while (answered < refused) await delay(20);
      const full = memory();
      const filling = heapMb;
      heapMb = 0;
      slowest = 0;
      sendLastByte();
      assert.equal((await publishing).status, 201, shape);
      const codes = (await Promise.all(waiting)).map(({ status: code }) => code);
      assert.equal(codes.filter((code) => code === 503).length, refused, `${shape}: ${codes}`);
      assert.ok(codes.every((code) => code < 500 || code === 503), `${shape}: ${codes}`);
      assert.deepEqual(await functions(), serving, shape);
      t.diagnostic(`${accounts.length * accepted} requests in line, ${shape}: ${full} when full, ${privateMb} MiB sampled private peak; peak ${memoryMb('VmHWM')} MiB resident; ${filling} MB of heap at most while it fills, ${heapMb} after; Pages answered after ${slowest} ms at most`);
    });
  }

  await downloads.recover();
  t.diagnostic(`at rest after the readers leave: ${memory()}`);
  const seen = await terminal?.stop();
  const { peakMb: heapPeakMb, cutMb } = await pagesHeap();
  t.diagnostic(`heap of Pages: ${heapPeakMb} MB at most, ${cutMb - heapPeakMb} MB under the bound that ends its thread`);
  assert.ok(cutMb - heapPeakMb >= 32, `${heapPeakMb} MB of heap is too close to the ${cutMb} MB that end the thread of Pages`);
  if (seen) t.diagnostic(`terminal: ${seen.lines} lines, the slowest after ${seen.slowest} ms, longest silence ${seen.silence} ms`);
  assert.ok(checks.length > 0, 'comments were written during the uploads');
  for (const check of checks) await check();
  assert.deepEqual(await functions(), serving);
  if (seen) assert.ok(seen.silence < 2000, `the terminal was silent for ${seen.silence} ms`);
  const peakMb = memoryMb('VmHWM');
  t.diagnostic(`total peak ${peakMb} MiB resident, ${privatePeakMb} MiB sampled private; ${refusals} uploads refused once, then accepted; ${checks.length} comments, ${conflicts} more tries after a 503`);
  assert.ok(peakMb < memoryLimitMib * 0.85, `peak RSS of ${peakMb} MiB must stay under 85 % of the ${memoryLimitMib} MiB pod limit`);
});
