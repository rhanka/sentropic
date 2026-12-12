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
});
