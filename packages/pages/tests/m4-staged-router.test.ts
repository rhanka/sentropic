import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { MiB, fakeStaging, legacyRouter, uploadReq } from './fixtures/m4-staged.ts';
import { site } from './fixtures/v0/server-http.ts';

// M4 wiring — legacy HTML publication converges on the staged-content service
// (design r2 §4.4): the upload streams into private staging and reaches
// PageStorePort.publishPage as a verified staged reference, never as a byte
// array, while the existing route contracts stay byte-identical.

const sha = (bytes: Uint8Array) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

test('publishes a maximum-size HTML upload as one staged reference, contract unchanged', async () => {
  const staging = fakeStaging();
  const { router, published } = legacyRouter(staging.port);
  const body = new Uint8Array(4 * MiB).fill(0x61);
  const response = await router(uploadReq('/upload/publish?title=Max', body, 'text/html'));
  assert.equal(response.status, 201);
  const { artifactId, url } = await response.json() as { artifactId: string; url: string };
  assert.equal(url, `${site}/p/${artifactId}`);
  assert.equal(published.length, 1);
  const [file] = published[0].files;
  assert.equal(file.path, 'index.html');
  assert.equal(file.mime, 'text/html');
  assert.equal(file.size, body.byteLength);
  assert.equal('bytes' in file, false, 'staged publication must not hand over a byte array');
  assert.equal(file.staged.sha256, sha(body));
  assert.equal(file.staged.byteLength, body.byteLength);
  assert.ok(file.staged.versionId.length > 0);
  assert.ok(staging.largestAppend() <= 5 * MiB, `largest staging part ${staging.largestAppend()}`);
});

test('keeps the existing refusal contracts and publishes nothing on refusal', async () => {
  const staging = fakeStaging();
  const { router, published } = legacyRouter(staging.port);
  const oversize = await router(uploadReq('/upload/publish?title=Big', new Uint8Array(4 * MiB + 1).fill(0x62), 'text/html'));
  assert.deepEqual([oversize.status, await oversize.json()], [400, { code: 'invalid_bundle' }]);
  const noTitle = await router(uploadReq('/upload/publish', new TextEncoder().encode('<p>x</p>'), 'text/html'));
  assert.deepEqual([noTitle.status, await noTitle.json()], [400, { code: 'invalid_title' }]);
  const wrongType = await router(uploadReq('/upload/publish?title=T', new TextEncoder().encode('<p>x</p>'), 'text/plain'));
  assert.deepEqual([wrongType.status, await wrongType.json()], [415, { code: 'unsupported_media_type' }]);
  assert.equal(published.length, 0);
  assert.equal(staging.objects.size, 0, 'a refused upload must leave no sealed version');
  assert.equal(staging.discarded.length, staging.seals(),
    'every sealed version of a refused upload must be withdrawn');
});

test('stages an upload under the signal of the route that carried it', async () => {
  // M6 — cancellation is not a property of a transport alone: the signal the
  // router was given for one upload reaches the storage operation that writes
  // its content, so a client that goes away stops its own staging.
  const controller = new AbortController();
  const staging = fakeStaging();
  const { router, published } = legacyRouter(staging.port);
  const response = await router({ ...uploadReq('/upload/publish?title=S',
    new TextEncoder().encode('<p>s</p>'), 'text/html'), signal: controller.signal });
  assert.equal(response.status, 201, await response.clone().text());
  assert.equal(published.length, 1);
  assert.equal(staging.signals.length, 1, 'the staged file must open once');
  assert.equal(staging.signals[0], controller.signal,
    'the staging of an upload must run under the signal of its route');
  assert.equal(staging.signals[0]!.aborted, false, 'the staging must start un-aborted');
});

test('publishes nothing for a route cancelled before its body was staged', async () => {
  // M6 — an upload whose route was cancelled stages nothing: no object is
  // opened, no version is sealed and nothing reaches the store.
  const controller = new AbortController();
  controller.abort();
  const staging = fakeStaging();
  const { router, published } = legacyRouter(staging.port);
  const response = await router({ ...uploadReq('/upload/publish?title=A',
    new TextEncoder().encode('<p>a</p>'), 'text/html'), signal: controller.signal });
  assert.deepEqual([response.status, await response.json()], [400, { code: 'invalid_bundle' }]);
  assert.equal(published.length, 0, 'a cancelled upload must publish nothing');
  assert.equal(staging.signals.length, 0, 'a cancelled upload must open no staging object');
  assert.equal(staging.objects.size, 0, 'a cancelled upload must leave no sealed version');
});

test('carries the route signal onto the web request it builds', async () => {
  // M6 — the authorization and the seam both read the web request the router
  // builds for a route; that request takes its lifetime from the route, so a
  // cancelled upload cancels the work of its own attempt and no other.
  const controller = new AbortController();
  const staging = fakeStaging();
  const built: Request[] = [];
  const { router } = legacyRouter(staging.port, { session: (request) => { built.push(request); } });
  const response = await router({ ...uploadReq('/upload/publish?title=W',
    new TextEncoder().encode('<p>w</p>'), 'text/html'), signal: controller.signal });
  assert.equal(response.status, 201, await response.clone().text());
  assert.equal(built.length, 1, 'the route must build exactly one session request');
  assert.equal(built[0]!.signal.aborted, false, 'the built request must start un-aborted');
  controller.abort();
  assert.equal(built[0]!.signal.aborted, true,
    'the web request must follow the signal of the route that built it');
});
