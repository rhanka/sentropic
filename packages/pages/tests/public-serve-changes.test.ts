// What a visitor without an account gets while a neutral page changes, and the places such visitors take.
import assert from 'node:assert/strict';
import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { test } from 'node:test';
import { compileArtifactsProfile, RADAR_ARTIFACTS_PROFILE } from '@sentropic/artifacts/mcp-core';
import { createSiteRouter } from '../server/router.ts';
import { createShell } from '../shell/svelte/host.ts';
import { artifactId, html, KiB, MiB, releaseId, site, type StoredFile, viewer } from './fixtures/counting-store.ts';
import { files, neutralFixture } from './fixtures/neutral-page.ts';

const nextId = 'd0000000-0000-4000-8000-000000000002';
const settle = async (turns = 100) => { for (let i = 0; i < turns; i++) await new Promise(setImmediate); };
const location = (response: Response) => [response.status, response.headers.get('location')];
const back = [302, `${site}/p/${artifactId}`];

test('a new version is shown at once, also when it arrives while the file is opened', async () => {
  const next: StoredFile = { path: 'next.html', mimeType: 'text/html', bytes: Buffer.from('<h1>Next</h1>') };
  for (const moment of ['before', 'decided', 'opened'] as const) {
    const { f, state, visit } = neutralFixture([...files, next]);
    const publish = () => f.republish(nextId, [{ ...next, path: 'index.html' }]);
    if (moment === 'before') publish();
    if (moment === 'decided') state.onAsk = () => { state.onAsk = () => {}; publish(); };
    if (moment === 'opened') f.hooks.onOpen = () => { f.hooks.onOpen = undefined; publish(); };
    const response = await visit('/');
    assert.deepEqual([response.status, await response.text()], [200, '<h1>Next</h1>'], moment);
    assert.equal(f.counts.open, 0);
  }
});

test('the accepted version is served while a newer one waits', async () => {
  const { f, state, visit } = neutralFixture([html(4 * KiB)]);
  const shown = f.current();
  f.republish(nextId, []);
  state.releaseId = shown;
  const response = await visit('/');
  assert.deepEqual([response.status, (await response.arrayBuffer()).byteLength], [200, 4 * KiB]);
  state.releaseId = nextId;
  assert.equal((await visit('/')).status, 404);
});

test('versions that keep changing give no old bytes and no endless loop', async () => {
  const { f, state, visit } = neutralFixture();
  state.onAsk = () => f.republish(state.asked % 2 ? nextId : releaseId);
  assert.equal((await visit('/')).status, 404);
  assert.ok(state.asked <= 6, `${state.asked} decisions`);
  assert.equal(f.counts.open, 0);
});

test('back to private closes the page at the next request, and while a file is opened', async () => {
  const { f, state, visit } = neutralFixture([html(MiB)]);
  f.hooks.onOpen = () => { state.visibility = undefined; };
  assert.deepEqual(location(await visit('/')), back);
  assert.deepEqual(location(await visit('/')), back);
  assert.equal((await visit('/index.html', { dest: 'empty' })).status, 404);
  assert.deepEqual([f.counts.opened, f.counts.open], [1, 0]);
});

test('a long download is cut once the page has closed, changed its setting or its version, or the database fails', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  for (const change of ['none', 'private', 'public', 'failure', 'version'] as const) {
    const { f, state, visit } = neutralFixture([html(8 * MiB)]);
    let sent = 0;
    let complete = true;
    try {
      for await (const chunk of (await visit('/')).body as unknown as AsyncIterable<Uint8Array>) {
        if (!sent && change === 'private') state.visibility = undefined;
        if (!sent && change === 'public') state.visibility = 'public';
        if (!sent && change === 'failure') state.fail = true;
        if (!sent && change === 'version') f.republish();
        if (sent < MiB && sent + chunk.byteLength >= MiB) t.mock.timers.tick(30_000);
        sent += chunk.byteLength;
      }
    } catch { complete = false; }
    assert.equal(complete, change === 'none', change);
    assert.ok(complete ? sent === 8 * MiB : sent <= MiB + 256 * KiB, `${change}: ${sent} bytes sent`);
    assert.equal(f.counts.open, 0);
  }
});

test('visitors take their own places: 36 answers and 5 files from S3 for a page, and none of another page or of a signed-in reader', async () => {
  const { f, visit } = neutralFixture([html(MiB)]);
  const sockets = Array.from({ length: 36 }, () => new Socket());
  const answers = sockets.map((socket) => visit('/', { socket }));
  await settle();
  assert.deepEqual([f.counts.open, f.counts.peak], [5, 5]);
  // At once, without waiting for a file from S3.
  await assert.rejects(Promise.race([f.reader.visitors!.rawPublic({ artifactId, releaseId, ownerId: 'owner', visibility: 'neutral' },
    { method: 'GET', path: '/' }), settle()]), { status: 503, code: 'too_many_downloads' });
  // The other page is not open here: it gets a place, then finds nothing to read.
  assert.equal(await f.reader.visitors!.rawPublic({ artifactId: nextId, releaseId, ownerId: 'owner', visibility: 'neutral' },
    { method: 'GET', path: '/' }), undefined);
  const refused = await visit('/');
  assert.deepEqual([refused.status, refused.headers.get('retry-after')], [503, '5']);
  const signedIn = await Promise.all(Array.from({ length: 10 }, () => f.get('/index.html')));
  assert.ok(signedIn.every(({ status }) => status === 200));
  assert.equal(f.counts.open, 15);
  await Promise.all(signedIn.map(({ body }) => body!.cancel()));
  sockets.slice(5).forEach((socket) => socket.destroy());
  for (const answer of await Promise.all(answers)) await answer.body?.cancel();
  await settle();
  assert.equal(f.counts.open, 0);
  assert.equal((await visit('/', { method: 'HEAD' })).status, 200, 'every place came back');
  const again = await Promise.all(Array.from({ length: 5 }, () => visit('/')));
  assert.ok(again.every(({ status }) => status === 200));
  await Promise.all(again.map(({ body }) => body!.cancel()));
});

test('/p/<id> sends everyone but the owner and the named people to the neutral page', async () => {
  const address = `https://${artifactId}.pages.example.test/`;
  let visibility: 'neutral' | 'public' | undefined;
  let asked = 0;
  const open = async (query = '', signedIn = false, named = false) => {
    const route = createSiteRouter({ shell: createShell(site, new URL(site).host, 'v0'), ready: async () => {},
      auth: { session: async () => signedIn ? viewer : null }, comments: { enabled: false }, v1: {
        readOnly: true, artifacts: { profile: compileArtifactsProfile(RADAR_ARTIFACTS_PROFILE) },
        reader: { gate: async () => named ? { artifactId, releaseId, channel: 'stable' } : undefined },
        publicPages: { publicPage: async () => { asked += 1; return visibility && { artifactId, releaseId, ownerId: 'owner', visibility }; }, publicUrl: () => address },
      } } as unknown as Parameters<typeof createSiteRouter>[0]);
    const req = new IncomingMessage(new Socket());
    req.method = 'GET';
    const path = `/p/${artifactId}`;
    return location(await route({ req, path, target: path + query, origin: site }));
  };
  const signIn = [302, `/auth/login?return_to=${encodeURIComponent(`/p/${artifactId}`)}`];
  for (visibility of [undefined, 'public'] as const) {
    assert.deepEqual([await open(), await open('', true), await open('', true, true)], [signIn, [404, null], [200, null]]);
  }
  visibility = 'neutral';
  assert.deepEqual([await open(), await open('', true), await open('', true, true)], [[302, address], [302, address], [200, null]]);
  asked = 0;
  await open('', true, true);
  assert.equal(asked, 0, 'a named reader costs no more queries');
  const version = `?releaseId=${releaseId}`;
  assert.match(String((await open(version))[1]), /^\/auth\/login\?/, 'an older version asks for an account');
  assert.deepEqual(await open(version, true), [404, null]);
});

test('sign-in serves the same page for private and unknown passages', async () => {
  const route = createSiteRouter({ shell: createShell(site, new URL(site).host, 'v0'), ready: async () => {},
    auth: { session: async () => null }, comments: { enabled: false }, v1: {
      readOnly: true, artifacts: { profile: compileArtifactsProfile(RADAR_ARTIFACTS_PROFILE) },
      publicPages: { publicPage: async (id: string) => id === artifactId
        ? { artifactId, releaseId, ownerId: 'owner', visibility: 'public' } : undefined },
    } } as unknown as Parameters<typeof createSiteRouter>[0]);
  const visit = async (id: string, dest?: string, language?: string) => {
    const req = new IncomingMessage(new Socket());
    req.method = 'GET';
    if (dest) req.headersDistinct = { 'sec-fetch-mode': ['navigate'], 'sec-fetch-dest': [dest] };
    if (language) req.headers = { 'accept-language': language };
    const path = `/p/${id}`;
    return route({ req, path, target: path, origin: site });
  };
  const first = await visit(artifactId, 'document');
  const second = await visit(nextId, 'document');
  assert.equal(first.status, 200);
  assert.equal(second.status, first.status);
  assert.deepEqual([...first.headers], [...second.headers]);
  assert.equal(first.headers.get('cache-control'), 'no-store');
  assert.match(first.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
  const body = await first.text();
  assert.equal(body.replaceAll(artifactId, nextId), await second.text());
  assert.match(body, /Sans JavaScript, la lecture reprend en haut de la page\./);
  assert.match(await (await visit(artifactId, 'document', 'en-CA')).text(), /Without JavaScript, reading resumes at the top of the page\./);
  assert.equal((await visit(artifactId, 'iframe')).status, 302);
  const fallback = await visit(artifactId);
  assert.equal(fallback.status, 302);
  assert.equal(new URL(fallback.headers.get('location')!, site).searchParams.get('return_to'), `/p/${artifactId}`);
});
