import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { compileArtifactsProfile, RADAR_ARTIFACTS_PROFILE } from '@sentropic/artifacts/mcp-core';
import { classifyArtifactFailure, ArtifactOperationError } from '@sentropic/artifacts/server/outcome-contract';
import { createStagedPublication } from '../server/adapters/staged-publication.ts';
import { createPagesArtifactRoutes, seamPublicationFailure } from '../server/v1/artifact-routes.ts';
import type { StagedReleaseFile } from '../server/ports.ts';
import { MiB, actor, fakeStaging } from './fixtures/m4-staged.ts';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// M4 wiring — the MCP dispatch seam (design r2 §4.6): a publication tools/call
// is walked as it arrives, its inline file contents are decoded straight into
// staged references, and only metadata plus staged refs reach the publication
// implementation. The pre-parsed body reader is never called for these
// requests, ordinary requests keep the existing reader, and the JSON-RPC
// envelopes and HTTP contracts are unchanged.

const sha = (bytes: Uint8Array) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const ARTIFACT = '11111111-1111-4111-8111-111111111111';
const enc = new TextEncoder();

async function* slices(text: string, chunkBytes = 64 * 1024) {
  const bytes = enc.encode(text);
  for (let at = 0; at < bytes.byteLength; at += chunkBytes) yield bytes.subarray(at, at + chunkBytes);
}

type StagedCall = { tool: string; artifactId: string; idempotencyKey: string;
  expectedCurrentReleaseId: string | null; files: readonly StagedReleaseFile[];
  edits?: readonly { path: string; oldStr: string; newStr: string }[];
  assets?: readonly Record<string, unknown>[]; keepUnmodifiedPaths?: boolean };

function fixture(inject: { onAppend?: (chunk: Uint8Array) => void;
  scopes?: readonly string[]; document?: Record<string, unknown> } = {}) {
  const staging = fakeStaging(inject.onAppend);
  const stagedCalls: StagedCall[] = [];
  const invoked: string[] = [];
  const calls: Array<{ tool: string; args: unknown }> = [];
  let reads = 0;
  const profile = compileArtifactsProfile({ ...RADAR_ARTIFACTS_PROFILE,
    rules: { ...RADAR_ARTIFACTS_PROFILE.rules,
      mimeTypes: [...RADAR_ARTIFACTS_PROFILE.rules.mimeTypes, 'image/png'] },
    profileRevisionId: 'pages-artifacts.v2', resultEnvelopeVersion: 2, requireExpectedCurrentReleaseId: true,
    operations: [...RADAR_ARTIFACTS_PROFILE.operations,
      { operation: 'publish_bundle_v2', limits: { idempotencyKeyMaxUnits: 256 }, defaults: { profile: {} } }],
    selectedCapabilities: [...new Set([...RADAR_ARTIFACTS_PROFILE.selectedCapabilities,
      'artifacts_publish', 'artifacts_publish_bundle_v2'] as const)] });
  const host = {
    profile, confirmation: {}, upload: {}, storageScopeId: 'pages-preprod',
    actor: async () => ({ ...actor,
      scopes: inject.scopes ?? ['pages:artifacts:read', 'pages:artifacts:write'] }),
    // The production host validates the invocation arguments against the same
    // compiled profile: a value the profile cannot read is refused with the
    // profile's `invalid_request` envelope, exactly as before the seam.
    invoke: async (tool: string, args: unknown) => {
      invoked.push(tool);
      calls.push({ tool, args });
      try {
        profile.validate(tool, args, isRecord(args) && typeof args.idempotencyKey === 'string'
          ? args.idempotencyKey : undefined);
      } catch (cause) {
        // The host maps a profile refusal the way the artifacts app does, so
        // the envelope carries the profile's own public code.
        return { ok: false, failure: classifyArtifactFailure(cause,
          { invocationId: 'inv-1', operation: tool.slice('artifacts_'.length), phase: 'entry',
            commitState: 'not_committed' }, (error) => error instanceof Error && 'category' in error &&
          typeof error.category === 'string'
          ? new ArtifactOperationError(error.category as 'invalid_request',
            { publicDetails: (error as { details?: Record<string, unknown> }).details }) : undefined) };
      }
      return { ok: true, result: { status: 200, body: { artifactId: ARTIFACT } } };
    },
    publishStaged: async (input: StagedCall) => { stagedCalls.push(input);
      return { ok: true, result: { status: 201, body: { artifactId: ARTIFACT, releaseId: 'r-1' } } }; },
  } as never;
  const route = createPagesArtifactRoutes(host, false, false, null,
    { publication: createStagedPublication({ staging: staging.port, keyPrefix: 'pages-staging/pages-preprod' }) });
  const read = async () => { reads += 1;
    if (inject.document !== undefined) return inject.document;
    throw new Error('whole-body reader must not run for streamed publish'); };
  const call = (url: string, body: string, signal?: AbortSignal) => route(new Request(url, { method: 'POST',
    headers: { 'content-type': 'application/json', origin: new URL(url).origin,
      'sec-fetch-site': 'same-origin', authorization: 'Bearer test-token' },
    ...(signal === undefined ? {} : { signal }) }), read, () => slices(body));
  return { call, staging, stagedCalls, invoked, calls, reads: () => reads };
}

test('streams a maximum-size MCP publish into staged references without materializing the body', async () => {
  const f = fixture();
  const text = 'x'.repeat(4 * MiB);
  const body = JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: {
    name: 'artifacts_publish', arguments: { artifactId: ARTIFACT, idempotencyKey: randomUUID(),
      expectedCurrentReleaseId: null, files: [{ path: 'index.html', mimeType: 'text/html', text }] } } });
  const response = await f.call('https://site.test/api/v1/mcp/apps/pages', body);
  assert.ok(response);
  assert.equal(response.status, 200);
  const payload = await response.json() as { id: number;
    result: { isError: boolean; structuredContent: { ok: boolean; output: { artifactId?: string } } } };
  assert.equal(payload.id, 7);
  assert.equal(payload.result.isError, false);
  assert.equal(payload.result.structuredContent.output.artifactId, ARTIFACT);
  assert.equal(f.reads(), 0, 'the whole-body reader ran');
  assert.equal(f.stagedCalls.length, 1);
  const [file] = f.stagedCalls[0].files;
  assert.equal(file.path, 'index.html');
  assert.equal('bytes' in file, false);
  assert.equal(file.staged.sha256, sha(enc.encode(text)));
  assert.equal(file.staged.byteLength, 4 * MiB);
  assert.ok(f.staging.largestAppend() <= 5 * MiB, `largest staging part ${f.staging.largestAppend()}`);
});

test('streams a bytes-array file regardless of JSON field order', async () => {
  const f = fixture();
  const bytes = Array.from({ length: 5000 }, (_, i) => (i * 31 + 7) % 256);
  bytes.splice(0, 8, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a); // PNG signature
  const body = JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: {
    name: 'artifacts_publish', arguments: { artifactId: ARTIFACT, idempotencyKey: randomUUID(),
      expectedCurrentReleaseId: null, files: [{ bytes, mimeType: 'image/png', path: 'pixel.png' }] } } });
  const response = await f.call('https://site.test/api/v1/mcp/apps/pages', body);
  assert.ok(response);
  const payload = await response.json() as { result: { isError: boolean } };
  assert.equal(payload.result.isError, false, JSON.stringify(payload));
  assert.equal(f.stagedCalls.length, 1);
  const [file] = f.stagedCalls[0].files;
  assert.equal(file.path, 'pixel.png');
  assert.equal(file.staged.sha256, sha(Uint8Array.from(bytes)));
});

test('refuses malformed and oversize streamed publishes without publishing', async () => {
  const f = fixture();
  const malformed = await f.call('https://site.test/api/v1/mcp/apps/pages', '{"jsonrpc":"2.0",');
  assert.ok(malformed);
  assert.deepEqual([malformed.status, await malformed.json()], [400, { code: 'invalid_json' }]);
  const bigText = 'y'.repeat(4 * MiB + 1);
  const oversize = await f.call('https://site.test/api/v1/mcp/apps/pages', JSON.stringify({
    jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'artifacts_publish', arguments: {
      artifactId: ARTIFACT, idempotencyKey: randomUUID(), expectedCurrentReleaseId: null,
      files: [{ path: 'index.html', mimeType: 'text/html', text: bigText }] } } }));
  assert.ok(oversize);
  // M5 — one file over its own decoded budget is a request-size refusal: the
  // pre-seam reader answered 413 before the profile ever saw the body.
  assert.equal(oversize.status, 413, await oversize.clone().text());
  assert.deepEqual(await oversize.json(), { code: 'body_too_large' },
    'oversize publish must fail, not publish');
  assert.equal(f.stagedCalls.length, 0);
  assert.equal(f.invoked.length, 0);
});

test('streams the HTTP publish route through the same seam', async () => {
  const f = fixture();
  const body = JSON.stringify({ artifactId: ARTIFACT, idempotencyKey: randomUUID(),
    expectedCurrentReleaseId: null, files: [{ path: 'index.html', mimeType: 'text/html', text: '<p>http</p>' }] });
  const response = await f.call('https://site.test/api/artifacts_publish', body);
  assert.ok(response);
  assert.equal(response.status, 201, await response.clone().text());
  assert.equal((await response.json() as { ok: boolean; output: { artifactId: string } }).output.artifactId, ARTIFACT);
  assert.equal(f.reads(), 0);
  assert.equal(f.stagedCalls.length, 1);
});

test('answers an over-budget HTTP publication with the body contract, not an envelope', async () => {
  // M5 — the publication route keeps the pre-seam size contract: content past
  // its bound is a 413 body_too_large of the body, with every sealed reference
  // withdrawn, never a JSON-RPC envelope about a request that is not MCP.
  const f = fixture();
  const body = JSON.stringify({ artifactId: ARTIFACT, idempotencyKey: randomUUID(),
    expectedCurrentReleaseId: null,
    files: [{ path: 'index.html', mimeType: 'text/html', text: 'y'.repeat(4 * MiB + 1) }] });
  const response = await f.call('https://site.test/api/artifacts_publish', body);
  assert.ok(response);
  assert.equal(response.status, 413, await response.clone().text());
  assert.deepEqual(await response.json(), { code: 'body_too_large' });
  assert.equal(f.stagedCalls.length, 0, 'an over-budget publication must not commit');
  assert.equal(f.staging.objects.size, 0, 'an over-budget publication left a sealed version behind');
});

test('withdraws every sealed reference when the aggregate content bound refuses', async () => {
  // N4: the fifth 4 MiB file pushes the attempt past its 16 MiB aggregate
  // budget. The version it just sealed must already be registered for
  // cleanup, or the refused attempt leaves one object nobody can reach.
  const f = fixture();
  const text = 'z'.repeat(4 * MiB);
  const files = [0, 1, 2, 3, 4].map((n) => ({ path: `pad${n}.html`, mimeType: 'text/html', text }));
  const body = JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: {
    name: 'artifacts_publish', arguments: { artifactId: ARTIFACT, idempotencyKey: randomUUID(),
      expectedCurrentReleaseId: null, files } } });
  const response = await f.call('https://site.test/api/v1/mcp/apps/pages', body);
  assert.ok(response);
  // M5 — a request whose content exceeds its configured bound answers the body
  // contract the pre-seam reader gave (413 body_too_large), not an envelope.
  assert.equal(response.status, 413, await response.clone().text());
  assert.deepEqual(await response.json(), { code: 'body_too_large' });
  assert.equal(f.stagedCalls.length, 0, 'an over-budget attempt must fail, not publish');
  assert.equal(f.staging.objects.size, 0, 'a refused attempt left a sealed staging version behind');
  assert.equal(f.staging.discarded.length, f.staging.seals(),
    'every sealed field must be withdrawn, the last one included');
  assert.ok(f.staging.seals() >= 5, `every sealed field is counted, saw ${f.staging.seals()}`);
});

test('publishes a text edit through the staged seam instead of refusing the variant', async () => {
  // B1 — an edit carries no content of its own: the host resolves it from the
  // release the caller pinpoints. The request must publish, not answer an
  // `unsupported_publication_variant` envelope for a form whose content never
  // travelled on the wire.
  const f = fixture();
  const edits = [{ path: 'index.html', oldStr: '<p>a</p>', newStr: '<p>b</p>' }];
  const base = '22222222-2222-4222-8222-222222222222';
  const body = JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'tools/call', params: {
    name: 'artifacts_publish', arguments: { artifactId: ARTIFACT, idempotencyKey: randomUUID(),
      expectedCurrentReleaseId: base, edits } } });
  const response = await f.call('https://site.test/api/v1/mcp/apps/pages', body);
  assert.ok(response);
  assert.equal(response.status, 200, await response.clone().text());
  const payload = await response.json() as { id: number;
    result: { isError: boolean; structuredContent: { ok: boolean; error?: { code?: string } } } };
  assert.equal(payload.id, 12, 'the JSON-RPC id must survive the publication');
  assert.equal(payload.result.isError, false, JSON.stringify(payload.result.structuredContent));
  assert.equal(f.stagedCalls.length, 1, 'an edit publication must reach the publication service');
  assert.deepEqual(f.stagedCalls[0]!.edits, edits, 'the host resolves the edits it was given');
  assert.deepEqual(f.stagedCalls[0]!.files, [], 'an edit publication stages no inline file');
});

test('publishes assets and a retained path set through the staged seam', async () => {
  // B1 — a bundle whose content is already pinned in storage (a CAS digest, a
  // staged upload, a copy or a carry) resolves from those references. The
  // retained paths of the expected release are the host's to carry, so the
  // flag must reach it rather than being refused here.
  const f = fixture();
  const assets = [{ path: 'pixel.png', digest: `sha256:${'a'.repeat(64)}`, size: 4, mimeType: 'image/png' }];
  const base = '22222222-2222-4222-8222-222222222222';
  const body = JSON.stringify({ jsonrpc: '2.0', id: 13, method: 'tools/call', params: {
    name: 'artifacts_publish_bundle_v2', arguments: { artifactId: ARTIFACT, idempotencyKey: randomUUID(),
      expectedCurrentReleaseId: base, keepUnmodifiedPaths: true,
      files: [{ path: 'index.html', mimeType: 'text/html', text: '<p>bundle</p>' }], assets } } });
  const response = await f.call('https://site.test/api/v1/mcp/apps/pages', body);
  assert.ok(response);
  assert.equal(response.status, 200, await response.clone().text());
  const payload = await response.json() as { result: { isError: boolean } };
  assert.equal(payload.result.isError, false, JSON.stringify(payload));
  assert.equal(f.stagedCalls.length, 1);
  const call = f.stagedCalls[0]!;
  assert.deepEqual(call.assets, assets, 'the host resolves the assets it was given');
  assert.equal(call.keepUnmodifiedPaths, true, 'the retained path set is the host decision');
  assert.deepEqual(call.files.map(({ path }) => path), ['index.html'],
    'the inline file still arrives as a staged reference');
  assert.equal('bytes' in call.files[0]!, false, 'the inline file must not be re-inlined');
});

test('normalizes the call arguments once and keeps the profile refusal for a malformed value', async () => {
  // M4 — one normalization: a missing or null `arguments` becomes `{}` and
  // that exact value reaches the invocation; a value the profile cannot read
  // is handed to it unchanged, so the pre-seam refusal contract is preserved
  // instead of silently becoming an empty argument object.
  const f = fixture();
  const call = (id: number, args?: unknown) => f.call('https://site.test/api/v1/mcp/apps/pages',
    JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call',
      params: { name: 'artifacts_get', ...(args === undefined ? {} : { arguments: args }) } }));
  const nulled = await call(31, null);
  assert.ok(nulled);
  assert.deepEqual(f.calls.at(-1), { tool: 'artifacts_get', args: {} }, 'null arguments must normalize to {}');
  const missing = await call(32);
  assert.ok(missing);
  assert.deepEqual(f.calls.at(-1), { tool: 'artifacts_get', args: {} }, 'missing arguments must normalize to {}');
  const malformed = await call(33, 'not-an-object');
  assert.ok(malformed);
  assert.deepEqual(f.calls.at(-1), { tool: 'artifacts_get', args: 'not-an-object' },
    'a malformed argument value must reach the profile unchanged');
  const payload = await malformed.json() as { id: number;
    result: { isError: boolean; structuredContent: { ok: boolean; error?: { code?: string } } } };
  assert.equal(payload.id, 33);
  assert.equal(payload.result.isError, true, 'the profile must refuse the malformed value');
  assert.equal(payload.result.structuredContent.error?.code, 'invalid_request', JSON.stringify(payload));
});

test('answers an ingestion failure with the walked id and the walked operation', async () => {
  // M5 — a failure raised while the request is walked cannot answer a null id:
  // the id was already on the wire. The operation the failure is classified
  // under is the walked tool, not a fixed publication name.
  const failure = new Error('staging storage unavailable');
  const f = fixture({ onAppend: () => { throw failure; } });
  const body = JSON.stringify({ jsonrpc: '2.0', id: 44, method: 'tools/call', params: {
    name: 'artifacts_publish', arguments: { artifactId: ARTIFACT, idempotencyKey: randomUUID(),
      expectedCurrentReleaseId: null, files: [{ path: 'index.html', mimeType: 'text/html', text: '<p>x</p>' }] } } });
  const response = await f.call('https://site.test/api/v1/mcp/apps/pages', body);
  assert.ok(response);
  assert.equal(response.status, 200);
  const payload = await response.json() as { id: number; result: { isError: boolean;
    structuredContent: { ok: boolean; error?: { code?: string } } } };
  assert.equal(payload.id, 44, 'the JSON-RPC id must survive an ingestion failure');
  assert.equal(payload.result.isError, true);
  assert.equal(payload.result.structuredContent.ok, false);
  assert.equal(typeof payload.result.structuredContent.error?.code, 'string');
  assert.equal(f.staging.objects.size, 0, 'a refused attempt left a sealed staging version behind');
  const classified = seamPublicationFailure('artifacts_publish_bundle_v2', failure);
  assert.equal(classified.operation, 'publish_bundle_v2', 'the failure must name the walked operation');
  assert.equal(classified.status, 500);
});

test('refuses a structurally unbounded walk with the body contract, not an envelope', async () => {
  // M5 — a document the walker cannot finish was never a call: it answers 400
  // with the body code the route contract already uses, and never an envelope
  // carrying a request that does not exist.
  const f = fixture();
  let deep: unknown = 'x';
  for (let level = 0; level < 40; level += 1) deep = { nested: deep };
  const body = JSON.stringify({ jsonrpc: '2.0', id: 45, method: 'tools/call', params: {
    name: 'artifacts_publish', arguments: { artifactId: ARTIFACT, idempotencyKey: randomUUID(),
      expectedCurrentReleaseId: null, opaque: deep,
      files: [{ path: 'index.html', mimeType: 'text/html', text: '<p>x</p>' }] } } });
  const response = await f.call('https://site.test/api/v1/mcp/apps/pages', body);
  assert.ok(response);
  assert.equal(response.status, 400, await response.clone().text());
  assert.deepEqual(await response.json(), { code: 'invalid_request' });
  assert.equal(f.staging.objects.size, 0);
});

test('decides the scope of a call before its content can be staged', async () => {
  // M3 — authorization is not a consequence of the walk: a caller without the
  // write scope must not be able to make the seam stage a single byte.
  const f = fixture({ scopes: ['pages:artifacts:read'] });
  const body = JSON.stringify({ jsonrpc: '2.0', id: 51, method: 'tools/call', params: {
    name: 'artifacts_publish', arguments: { artifactId: ARTIFACT, idempotencyKey: randomUUID(),
      expectedCurrentReleaseId: null, files: [{ path: 'index.html', mimeType: 'text/html',
        text: 'x'.repeat(64 * 1024) }] } } });
  const response = await f.call('https://site.test/api/v1/mcp/apps/pages', body);
  assert.ok(response);
  assert.equal(response.status, 403, await response.clone().text());
  assert.equal(f.staging.appends(), 0, 'an unauthorized call staged bytes');
  assert.equal(f.reads(), 0, 'an unauthorized call must not reach the whole-body reader either');
  assert.equal(f.stagedCalls.length, 0);
});

test('never stages the content of an ordinary call', async () => {
  // M3 — only a publication has content to stage. An ordinary call whose
  // arguments happen to carry a `text` member keeps that member as the value
  // it is: no content field is activated for a tool the seal did not stream.
  const document = { jsonrpc: '2.0', id: 52, method: 'tools/call', params: {
    name: 'artifacts_get', arguments: { artifactId: ARTIFACT, text: 'not content for this tool' } } };
  const f = fixture({ document });
  const response = await f.call('https://site.test/api/v1/mcp/apps/pages', JSON.stringify(document));
  assert.ok(response);
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(f.reads(), 0, 'the walked ordinary call must not be read twice');
  assert.equal(f.staging.appends(), 0, 'an ordinary call must not reach the content step');
  assert.equal(f.stagedCalls.length, 0);
  assert.deepEqual(f.calls.at(-1), { tool: 'artifacts_get',
    args: { artifactId: ARTIFACT, text: 'not content for this tool' } });
});

test('stages nothing before the call it belongs to is authorized', async () => {
  // M3 — the seal decides from the call's own name, and only a publication
  // that was allowed to stream may stage a byte. A document that declares its
  // content ahead of its call identity therefore stages nothing: what a caller
  // sent can never authorize itself.
  const f = fixture();
  const body = JSON.stringify({ jsonrpc: '2.0', id: 53, method: 'tools/call',
    params: { arguments: { artifactId: ARTIFACT, idempotencyKey: randomUUID(),
      expectedCurrentReleaseId: null, files: [{ path: 'index.html', mimeType: 'text/html',
        text: 'x'.repeat(64 * 1024) }] }, name: 'artifacts_publish' } });
  const response = await f.call('https://site.test/api/v1/mcp/apps/pages', body);
  assert.ok(response);
  assert.equal(response.status, 200, await response.clone().text());
  const payload = await response.json() as { id: number; result: { isError: boolean } };
  assert.equal(payload.id, 53);
  assert.equal(payload.result.isError, true,
    'unwalked content must be refused, never published from a value the seal never saw');
  assert.equal(f.staging.appends(), 0, 'a call staged content before it was authorized');
  assert.equal(f.stagedCalls.length, 0);
  assert.equal(f.staging.objects.size, 0);
});

test('stages a request under the signal of that request', async () => {
  // M6 — the cancellation of a request is not a property of the transport the
  // request arrived on: the signal the route was given reaches the storage
  // operation that stages its content, end to end.
  const controller = new AbortController();
  const f = fixture();
  const body = JSON.stringify({ jsonrpc: '2.0', id: 61, method: 'tools/call', params: {
    name: 'artifacts_publish', arguments: { artifactId: ARTIFACT, idempotencyKey: randomUUID(),
      expectedCurrentReleaseId: null, files: [{ path: 'index.html', mimeType: 'text/html', text: '<p>c</p>' }] } } });
  const response = await f.call('https://site.test/api/v1/mcp/apps/pages', body, controller.signal);
  assert.ok(response);
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(f.staging.signals.length, 1, 'the staged field must open once');
  const staged = f.staging.signals[0]!;
  assert.equal(staged.aborted, false, 'the staging must start un-aborted');
  controller.abort();
  assert.equal(staged.aborted, true,
    'the signal of the staged content must follow the request that owns it');
});

test('stops staging a request whose signal is already aborted', async () => {
  // M6 — a request that was cancelled before its content arrived stages
  // nothing and answers its failure, instead of writing to storage nobody
  // will read.
  const controller = new AbortController();
  controller.abort();
  const f = fixture();
  const body = JSON.stringify({ jsonrpc: '2.0', id: 62, method: 'tools/call', params: {
    name: 'artifacts_publish', arguments: { artifactId: ARTIFACT, idempotencyKey: randomUUID(),
      expectedCurrentReleaseId: null, files: [{ path: 'index.html', mimeType: 'text/html',
        text: 'x'.repeat(128 * 1024) }] } } });
  const response = await f.call('https://site.test/api/v1/mcp/apps/pages', body, controller.signal);
  assert.ok(response);
  assert.equal(f.stagedCalls.length, 0, 'an aborted request must not publish');
  assert.equal(f.staging.objects.size, 0, 'an aborted request must not leave a sealed version');
});

test('validates the descriptors the caller submitted, not a rewritten copy', async () => {
  // B2 — the profile decides on the entry that was sent. An entry carrying a
  // property the inline file form does not allow is refused here, exactly as
  // the parsed path refuses it, instead of being rebuilt into a valid-looking
  // entry that publishes content the profile never accepted.
  const f = fixture();
  const body = JSON.stringify({ jsonrpc: '2.0', id: 71, method: 'tools/call', params: {
    name: 'artifacts_publish', arguments: { artifactId: ARTIFACT, idempotencyKey: randomUUID(),
      expectedCurrentReleaseId: null, files: [{ path: 'index.html', mimeType: 'text/html',
        text: '<p>b2</p>', digest: `sha256:${'a'.repeat(64)}` }] } } });
  const response = await f.call('https://site.test/api/v1/mcp/apps/pages', body);
  assert.ok(response);
  assert.equal(response.status, 200, await response.clone().text());
  const payload = await response.json() as { id: number; result: { isError: boolean;
    structuredContent: { ok: boolean; error?: { code?: string } } } };
  assert.equal(payload.id, 71);
  assert.equal(payload.result.isError, true, 'a descriptor the profile refuses must be refused');
  assert.equal(payload.result.structuredContent.ok, false);
  assert.equal(payload.result.structuredContent.error?.code, 'invalid_request', JSON.stringify(payload));
  assert.equal(f.stagedCalls.length, 0, 'a refused descriptor must not publish');
  assert.equal(f.staging.objects.size, 0, 'a refused attempt must leave no sealed version');
  assert.equal(f.staging.discarded.length, 1, 'the staged field of a refused attempt must be withdrawn');
});

test('withdraws the staged content when the declared type cannot be validated', async () => {
  // M9 — a publication refused because a staged file is not the type it
  // declares is a refused attempt like any other: the reference it sealed is
  // withdrawn, so staging keeps nothing the store never received.
  const f = fixture();
  const body = JSON.stringify({ jsonrpc: '2.0', id: 81, method: 'tools/call', params: {
    name: 'artifacts_publish', arguments: { artifactId: ARTIFACT, idempotencyKey: randomUUID(),
      expectedCurrentReleaseId: null, files: [{ path: 'pixel.png', mimeType: 'image/png',
        text: '<p>not a png</p>' }] } } });
  const response = await f.call('https://site.test/api/v1/mcp/apps/pages', body);
  assert.ok(response);
  assert.equal(response.status, 200, await response.clone().text());
  const payload = await response.json() as { result: { isError: boolean } };
  assert.equal(payload.result.isError, true, JSON.stringify(payload));
  assert.equal(f.stagedCalls.length, 0, 'a refused type must not publish');
  assert.equal(f.staging.objects.size, 0, 'a refused type left its staged version behind');
  assert.equal(f.staging.discarded.length, f.staging.seals(),
    'every sealed version of a refused type is withdrawn');
});

test('refuses staged content no file entry consumes, on both branches (R4)', async () => {
  // R4 — every staged reference must be consumed exactly once, with or
  // without `files`: a stray content field stages bytes no file entry owns,
  // and silently publishing around them would discard staged content the
  // request actually carried.
  const base = '22222222-2222-4222-8222-222222222222';
  const withoutFiles = fixture();
  const body = JSON.stringify({ jsonrpc: '2.0', id: 91, method: 'tools/call', params: {
    name: 'artifacts_publish_bundle_v2', arguments: { artifactId: ARTIFACT,
      idempotencyKey: randomUUID(), expectedCurrentReleaseId: base,
      assets: [{ path: 'pixel.png', digest: `sha256:${'a'.repeat(64)}`, size: 4, mimeType: 'image/png' }],
      profile: { text: 'stray content no file entry owns' } } } });
  const response = await withoutFiles.call('https://site.test/api/v1/mcp/apps/pages', body);
  assert.ok(response);
  const payload = await response.json() as { result: { isError: boolean; structuredContent?: unknown } };
  assert.equal(payload.result.isError, true, 'unmatched staged content must refuse, not publish around it');
  const code = (payload.result.structuredContent as { error?: { code?: string } }).error?.code;
  assert.equal(code, 'staged_content_unmatched',
    'the refusal must carry the staged-accounting code, not a profile or generic code');
  assert.equal(withoutFiles.stagedCalls.length, 0, 'an unmatched staged reference must not publish');
  assert.ok(withoutFiles.staging.seals() >= 1,
    `the stray field really sealed a version, saw ${withoutFiles.staging.seals()}`);
  assert.equal(withoutFiles.staging.discarded.length, withoutFiles.staging.seals(),
    'the unmatched staged version is withdrawn');

  const f = fixture();
  const withFiles = JSON.stringify({ jsonrpc: '2.0', id: 92, method: 'tools/call', params: {
    name: 'artifacts_publish_bundle_v2', arguments: { artifactId: ARTIFACT,
      idempotencyKey: randomUUID(), expectedCurrentReleaseId: base,
      files: [{ path: 'index.html', mimeType: 'text/html', text: '<p>owned</p>' }],
      profile: { text: 'stray content no file entry owns' } } } });
  const second = await f.call('https://site.test/api/v1/mcp/apps/pages', withFiles);
  assert.ok(second);
  const secondPayload = await second.json() as { result: { isError: boolean;
    structuredContent: { error?: { code?: string } } } };
  assert.equal(secondPayload.result.isError, true,
    'a staged reference beyond the file entries must refuse');
  assert.equal(secondPayload.result.structuredContent.error?.code, 'staged_content_unmatched',
    'the refusal must carry the staged-accounting code, not a profile or generic code');
  assert.equal(f.stagedCalls.length, 0, 'partially consumed staged content must not publish');
  assert.ok(f.staging.seals() >= 2,
    `the owned and stray fields really sealed versions, saw ${f.staging.seals()}`);
  assert.equal(f.staging.discarded.length, f.staging.seals(),
    'every sealed version of the refused attempt is withdrawn on this branch too');
});
