import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { request, type IncomingMessage, type ServerOptions } from 'node:http';
import { setImmediate as turn } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { signedIn, startUploadSite } from './fixtures/upload-site.ts';
import { createBodyAdmission, maxEditedOtherBytes, maxEditedTextBytes, maxJsonValues, maxWaiting, maxWaitingBytes, maxWaitingBytesPerOwner, maxWaitingPerOwner, maxWaitMs } from '../server/body-admission.ts';
import { client, rawBase, sameOrigin, site, streamPublish } from './fixtures/v0/server-http.ts';

const mebibyte = 1024 * 1024;
const html = Buffer.alloc(2 * mebibyte, 0x61);
const json = { 'Content-Type': 'application/json' };
const publication = { artifactId: '11111111-1111-4111-8111-111111111111',
  files: [{ path: 'index.html', mimeType: 'text/html', text: html.toString() }] };
// The three ways to publish: browser form, API and agent.
const routes = [
  { path: '/upload/publish?title=Large', headers: { 'Content-Type': 'text/html' }, body: html },
  { path: '/api/artifacts_publish', headers: json, body: Buffer.from(JSON.stringify(publication)) },
  { path: '/api/v1/mcp/apps/pages', headers: json, body: Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1,
    method: 'tools/call', params: { name: 'artifacts_publish', arguments: publication } })) },
];
type Route = (typeof routes)[number];
/** One tool call, as the site and as an agent send it. */
const agentRoutes = (name: string, args: object): Route[] => [
  { path: `/api/${name}`, headers: json, body: Buffer.from(JSON.stringify(args)) },
  { path: routes[2].path, headers: json, body: Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })) },
];
const busy = { code: 'upload_busy', message: 'Another large upload is in progress. Send the same request again after 5 seconds.' };
const accepted = (answer: { status: number }, message?: string) =>
  assert.ok([200, 201].includes(answer.status), `${message}: ${answer.status}`);

async function start(t: TestContext, options?: ServerOptions) {
  let held: { entered: () => void; left: Promise<void> } | undefined;
  const failures: Error[] = [];
  const published: unknown[] = [];
  const upload = await startUploadSite(async (args) => {
    published.push(args);
    const pending = held;
    held = undefined;
    pending?.entered();
    await pending?.left;
    const failure = failures.shift();
    if (failure) throw failure;
  }, options);
  t.after(upload.close);
  const call = client(upload.port);
  const headers = { ...sameOrigin(site), ...signedIn };
  const send = (route: Route) => call(route.path, { method: 'POST', headers: { ...headers, ...route.headers }, body: route.body });
  // Keeps the next publication in the storage until `leave` is called.
  const hold = () => {
    let leave = () => {};
    let entered = () => {};
    const inStorage = new Promise<void>((resolve) => { entered = resolve; });
    held = { entered, left: new Promise((resolve) => { leave = resolve; }) };
    return { inStorage, leave };
  };
  // Starts a large body and never ends it. Resolves once the server is reading it.
  const begin = async (route: Route, sent: Record<string, string> = headers) => {
    const received = once(upload.server, 'request') as Promise<[IncomingMessage]>;
    const req = request({ hostname: '127.0.0.1', port: upload.port, path: route.path, method: 'POST', agent: false,
      headers: { Host: rawBase, ...route.headers, ...sent, 'Content-Length': 8 * mebibyte } });
    req.on('error', () => undefined);
    t.after(() => req.destroy());
    const answer = new Promise<IncomingMessage>((resolve) => { req.on('response', resolve); });
    req.write(Buffer.alloc(64 * 1024, 0x61));
    const [incoming] = await received;
    while (!incoming.listenerCount('readable')) await turn();
    const closed = new Promise((resolve) => { incoming.on('close', resolve); });
    return { req, closed, answer };
  };
  // Resolves once the next request that needs a turn has asked for it, with the answer it will get.
  const inLine = () => (once(upload.line, 'wait') as Promise<[{ answer: Promise<boolean> }]>).then(([asked]) => asked);
  return { ...upload, headers, send, hold, inLine, begin, failures, published };
}

test('a second large body is refused with Retry-After on every route, then accepted', { timeout: 30_000 }, async (t) => {
  const { attempts, headers, hold, port, send } = await start(t);
  const zip = { path: routes[0].path, headers: { 'Content-Type': 'application/zip' }, body: Buffer.from('PK') };
  for (const [index, first] of routes.entries()) {
    const { inStorage, leave } = hold();
    const publishing = send(first);
    await inStorage;
    const counted = attempts.count;
    for (const second of routes) {
      const middle = second.body.length / 2;
      // Half of the body is still on its way when the server refuses: the client reads the answer.
      const refused = await streamPublish(port, { ...headers, ...second.headers, 'Content-Length': second.body.length },
        [second.body.subarray(0, middle), second.body.subarray(middle)], { path: second.path });
      assert.deepEqual([refused.status, JSON.parse(refused.body)], [503, busy], second.path);
      assert.equal(refused.headers['retry-after'], '5');
    }
    // A ZIP takes the place whatever its size, since it may unpack to 64 MiB.
    assert.equal((await send(zip)).status, 503);
    assert.equal(attempts.count, counted, 'a refusal costs no attempt');
    // Same answer when the client does not announce the size. A small page does not wait.
    assert.equal((await streamPublish(port, { ...headers }, [html])).status, 503);
    accepted(await send({ ...routes[0], body: Buffer.from('<p>small') }), 'small page');
    leave();
    accepted(await publishing, first.path);
    accepted(await send(routes[(index + 1) % routes.length]), 'after a success');
    assert.equal((await send(zip)).status, 400);
  }
});

test('the place is free again after an error and after a disconnect', { timeout: 30_000 }, async (t) => {
  const { begin, failures, send } = await start(t);
  for (const route of routes) {
    failures.push(new Error('storage failed'));
    assert.equal((await send(route)).status, 500, route.path);
    accepted(await send(route), route.path);

    const { closed, req } = await begin(route);
    assert.equal((await send(route)).status, 503, route.path);
    req.destroy();
    await closed;
    await turn();
    accepted(await send(route), route.path);
  }
});

test('the place is free again when the server cuts a client that stopped sending', { timeout: 30_000 }, async (t) => {
  // The limits of app.ts, shortened: 30 s there.
  const { begin, send } = await start(t, { requestTimeout: 500, headersTimeout: 500, connectionsCheckingInterval: 100 });
  for (const route of routes) {
    const { answer, closed } = await begin(route);
    assert.equal((await send(route)).status, 503, route.path);
    assert.equal((await answer).statusCode, 408);
    await closed;
    await turn();
    accepted(await send(route), route.path);
  }
});

test('an anonymous request never takes the place, and is answered after 25 s at most', { timeout: 30_000 }, async (t) => {
  const { begin, send } = await start(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const route of routes) {
    const { answer } = await begin(route, sameOrigin(site));
    accepted(await send(route), route.path);
    t.mock.timers.tick(25_000);
    const refused = await answer;
    assert.deepEqual([refused.statusCode, refused.headers.connection], [401, 'close'], route.path);
  }
});

test('memory stays flat while a refused body is dropped', { timeout: 30_000 }, async (t) => {
  const { headers, hold, port, send } = await start(t);
  setFlagsFromString('--expose_gc');
  const collect = runInNewContext('gc') as () => void;
  // Node frees collected buffers in the background: collect and read again, for 2 s at most.
  const keptAbove = async (before: number) => {
    const deadline = performance.now() + 2000;
    for (;;) {
      collect();
      await turn();
      const kept = process.memoryUsage().arrayBuffers - before;
      if (kept < 8 * mebibyte || performance.now() > deadline) return kept;
    }
  };
  const { inStorage, leave } = hold();
  const publishing = send(routes[0]);
  await inStorage;
  await keptAbove(0);
  const before = process.memoryUsage().arrayBuffers;
  const req = request({ hostname: '127.0.0.1', port, path: routes[0].path, method: 'POST', agent: false,
    headers: { Host: rawBase, ...headers, ...routes[0].headers, 'Content-Length': 64 * mebibyte } });
  t.after(() => req.destroy());
  const answer = once(req, 'response') as Promise<[IncomingMessage]>;
  const block = Buffer.alloc(mebibyte, 0x61);
  for (let sent = 1; sent <= 64; sent += 1) {
    if (!req.write(block)) await once(req, 'drain');
    if (sent % 8) continue;
    const kept = await keptAbove(before);
    assert.ok(kept < 8 * mebibyte, `${kept} bytes kept after ${sent} MiB`);
  }
  req.end();
  assert.equal((await answer)[0].statusCode, 503);
  leave();
  accepted(await publishing, 'first upload');
});

test('stored files wait for the place, unless they are known to be small', { timeout: 30_000 }, async (t) => {
  const { hold, inLine, send, stored } = await start(t);
  const [form] = routes;
  const artifactId = publication.artifactId;
  const release = stored.releaseId;
  const small = 'a small one does not wait';
  const calls: [string, object, string?][] = [
    ['artifacts_commit_upload', { artifactId, uploadId: release, size: 10 }, small],
    ['artifacts_commit_upload', { artifactId, uploadId: 'unknown', size: 10 }],
    ['artifacts_publish_bundle', { artifactId, assets: [{ path: 'a.png', uploadId: release }] }],
    ['artifacts_publish_bundle_v2', { artifactId, keepUnmodifiedPaths: true, expectedCurrentReleaseId: release }],
    ['artifacts_revert', { artifactId, targetReleaseId: release }, small],
    ['artifacts_publish', { artifactId, edits: [], expectedCurrentReleaseId: release }, small],
    // The size of another release than the current one is not known.
    ['artifacts_publish', { artifactId, edits: [], expectedCurrentReleaseId: artifactId }],
  ];
  for (const [name, args, withoutPlace] of calls) {
    for (const route of agentRoutes(name, args)) {
      const label = `${name} on ${route.path}`;
      stored.size = withoutPlace ? 2 * mebibyte : mebibyte;
      const upload = hold();
      const uploading = send(form);
      await upload.inStorage;
      const reading = hold();
      const queued = inLine();
      const read = send(route);
      assert.equal(await Promise.race([queued.then(() => 'in line'), reading.inStorage.then(() => 'in the storage')]), 'in line', label);
      upload.leave();
      accepted(await uploading, label);
      await reading.inStorage;
      assert.equal((await send(form)).status, 503, `a large form during ${label}`);
      reading.leave();
      accepted(await read, label);

      if (!withoutPlace) continue;
      stored.size = mebibyte;
      const second = hold();
      const secondUpload = send(form);
      await second.inStorage;
      accepted(await send(route), `${label}: ${withoutPlace}`);
      second.leave();
      accepted(await secondUpload, `after ${label}`);
    }
  }
});

test('a client that leaves the line does not get the place, and the line ends when the server closes', { timeout: 30_000 }, async (t) => {
  const { headers, hold, inLine, port, send, server, stored } = await start(t);
  stored.size = 2 * mebibyte;
  const [route] = agentRoutes('artifacts_commit_upload', { artifactId: publication.artifactId, uploadId: stored.releaseId });
  const upload = hold();
  const uploading = send(routes[0]);
  await upload.inStorage;
  const left = inLine();
  const req = request({ hostname: '127.0.0.1', port, path: route.path, method: 'POST', agent: false,
    headers: { Host: rawBase, ...headers, ...route.headers } });
  req.on('error', () => undefined);
  req.end(route.body);
  const { answer } = await left;
  req.destroy();
  assert.equal(await answer, false);

  const queued = inLine();
  const waiting = send(route);
  await queued;
  server.close();
  const refused = await waiting;
  assert.deepEqual([refused.status, refused.headers['retry-after'], JSON.parse(refused.body)], [503, '5', busy]);
  upload.leave();
  accepted(await uploading, 'the upload in progress ends');
});

test('the line is served in order, and is bounded in time, in number and for each account', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const admission = createBodyAdmission();
  const caller = () => ({ socket: Object.assign(new EventEmitter(), { destroyed: false }) }) as unknown as IncomingMessage;
  const holder = caller();
  assert.equal(await admission.wait(holder, 'a', 1), true);
  assert.equal(await admission.wait(holder, 'a', 1), true, 'the holder may ask again');
  const callers = Array.from({ length: maxWaiting }, caller);
  const answers: string[] = [];
  const line = callers.map((req, index) => admission.wait(req, `account ${Math.floor(index / maxWaitingPerOwner)}`, 1)
    .then((granted) => { answers.push(`${index} ${granted}`); }));
  assert.equal(await admission.wait(caller(), 'another account', 1), false, 'the line is full');
  admission.release(callers[1]);
  admission.release(holder);
  await line[0];
  assert.equal(admission.claim(caller()), false, 'the place goes straight to the next in line');
  callers[1].socket.emit('close');
  admission.release(callers[0]);
  await line[2];
  assert.deepEqual(answers, ['0 true', '1 false', '2 true']);
  assert.equal(await admission.wait(caller(), 'account 1', 1), false, 'one account cannot fill the line');
  // This client has left, but its 'close' has not run yet.
  Object.assign(callers[3].socket, { destroyed: true });
  admission.release(callers[2]);
  await line[4];
  assert.deepEqual(answers.slice(3), ['3 false', '4 true']);
  t.mock.timers.tick(maxWaitMs);
  await Promise.all(line);
  assert.ok(answers.slice(5).every((answer) => answer.endsWith('false')));
  admission.release(callers[4]);
  assert.equal(admission.claim(holder), true, 'nobody is left in line');
  assert.ok(callers.every(({ socket }) => socket.listenerCount('close') === 0));
});

test('the line is bounded by the JSON that it holds, for all and for each account', { timeout: 30_000 }, async (t) => {
  const admission = createBodyAdmission();
  const caller = () => ({ socket: Object.assign(new EventEmitter(), { destroyed: false }) }) as unknown as IncomingMessage;
  const holder = caller();
  assert.equal(await admission.wait(holder, 'a', maxWaitingBytes + 1), true, 'nobody waits');
  const answers = Array.from({ length: maxWaitingBytes / maxWaitingBytesPerOwner }, (_, index) => {
    const answer = admission.wait(caller(), `account ${index}`, maxWaitingBytesPerOwner);
    return [admission.wait(caller(), `account ${index}`, 1), answer];
  });
  for (const [second] of answers) assert.equal(await second, false, 'one account cannot take more than its part');
  assert.equal(await admission.wait(caller(), 'another account', 1), false, 'the line is full');
  admission.stop();
  for (const [, first] of answers) assert.equal(await first, false);

  // The size is the one of the JSON received.
  const { hold, inLine, send, stored } = await start(t);
  const [route] = agentRoutes('artifacts_publish', { artifactId: publication.artifactId, edits: ['a'.repeat(600 * 1024)], expectedCurrentReleaseId: stored.releaseId });
  stored.size = 2 * mebibyte;
  const upload = hold();
  const uploading = send(routes[0]);
  await upload.inStorage;
  const queued = inLine();
  const first = send(route);
  await queued;
  assert.equal((await send(route)).status, 503);
  upload.leave();
  accepted(await uploading);
  accepted(await first);
});

test('a request that waits holds its bytes, not the objects of its JSON', { timeout: 60_000 }, async (t) => {
  const { hold, published, send, stored } = await start(t);
  setFlagsFromString('--expose_gc');
  const collect = runInNewContext('gc') as () => void;
  const heapMb = async () => { await turn(); collect(); return process.memoryUsage().heapUsed / mebibyte; };
  stored.size = 2 * mebibyte;
  // The heaviest JSON once parsed: small objects that all have another field name, as many as one text may hold.
  const edits = Array.from({ length: maxJsonValues / 2 - 100 }, (_, index) => ({ [index.toString(36).padStart(3, '0')]: 1 }));
  const args = { artifactId: publication.artifactId, expectedCurrentReleaseId: stored.releaseId, edits };
  for (const route of agentRoutes('artifacts_publish', args)) {
    // Every request has its JSON and asks the storage for the size of its release, before it may stand in line.
    let answer = () => {};
    const listed = new Promise<void>((resolve) => { answer = resolve; });
    let asked = 0;
    stored.list = async () => { asked += 1; await listed; };
    const before = await heapMb();
    const waiting = Array.from({ length: maxWaiting }, () => send(route));
    // After a failure, the end of the server cuts them all.
    for (const sent of waiting) sent.catch(() => undefined);
    while (asked < maxWaiting) await turn();
    const kept = await heapMb() - before;
    t.diagnostic(`${maxWaiting} requests of ${route.body.length} bytes on ${route.path} keep ${kept.toFixed(1)} MB of heap`);
    assert.ok(kept < 16, `${kept.toFixed(1)} MB of heap kept by ${maxWaiting} requests on ${route.path}`);

    // Those that the line takes are answered from their whole JSON, the others are told to come back.
    const upload = hold();
    const uploading = send(routes[0]);
    await upload.inStorage;
    published.length = 0;
    answer();
    const inLine = Math.floor(maxWaitingBytesPerOwner / route.body.length);
    let refused = 0;
    for (const sent of waiting) void sent.then(({ status }) => { if (status === 503) refused += 1; }, () => undefined);
    while (refused < maxWaiting - inLine) await turn();
    upload.leave();
    accepted(await uploading);
    const answers = await Promise.all(waiting);
    assert.equal(answers.filter(({ status }) => status === 503).length, maxWaiting - inLine);
    assert.deepEqual(published, Array(inLine).fill(args));
  }
});

test('an edit is refused before a release too large to edit is loaded, on both routes', { timeout: 30_000 }, async (t) => {
  const { hold, send, stored } = await start(t);
  const args = { artifactId: publication.artifactId, expectedCurrentReleaseId: stored.releaseId, edits: [] };
  for (const route of agentRoutes('artifacts_publish', args)) {
    // Text and other files share one budget: half of each is the limit too.
    for (const [mimeType, limit, others] of [
      ['text/html', maxEditedTextBytes, []], ['image/png', maxEditedOtherBytes, []],
      ['text/html', maxEditedTextBytes / 2, [{ mimeType: 'image/png', size: maxEditedOtherBytes / 2 }]],
    ] as const) {
      Object.assign(stored, { mimeType, size: limit + 1, others });
      // Held in the storage, a publication that got there would never answer.
      const { leave } = hold();
      const refused = await send(route);
      assert.equal(refused.status, 413, `${mimeType} on ${route.path}`);
      const { code, message } = JSON.parse(refused.body);
      assert.equal(code, 'release_too_large_to_edit');
      assert.match(message, /at most 10 MiB of text or 14 MiB of other files, counted together.*artifacts_create_upload.*publication form/u);
      leave();
      stored.size = limit;
      accepted(await send(route), `${mimeType} at the limit on ${route.path}`);
    }
  }
});

test('in the older mode too, a refusal costs no attempt', { timeout: 30_000 }, async (t) => {
  let leave = () => {};
  const left = new Promise<void>((resolve) => { leave = resolve; });
  let entered = () => {};
  const inStorage = new Promise<void>((resolve) => { entered = resolve; });
  const actor = { iss: 'https://idp.example.test', sub: 'owner', name: 'Owner', email: 'owner@example.test', emailVerified: true, admin: false };
  // Two attempts an hour: the two uploads that are accepted.
  const legacy = { readOnly: false, uploadAttemptsPerHour: 2, lookupAttemptsPerHour: 1,
    pages: { publishPage: async () => { entered(); await left; } } };
  const upload = await startUploadSite(async () => undefined, {}, { legacy, session: actor });
  t.after(upload.close);
  const call = client(upload.port);
  const send = () => call(routes[0].path, { method: 'POST', headers: { ...sameOrigin(site), ...routes[0].headers }, body: html });
  const publishing = send();
  await inStorage;
  for (let refusals = 0; refusals < 3; refusals += 1) assert.equal((await send()).status, 503);
  leave();
  assert.equal((await publishing).status, 201);
  assert.equal((await send()).status, 201);
  assert.equal((await send()).status, 429);
});
