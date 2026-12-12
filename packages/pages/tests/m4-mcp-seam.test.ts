import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { compileArtifactsProfile, RADAR_ARTIFACTS_PROFILE } from '@sentropic/artifacts/mcp-core';
import { classifyArtifactFailure, ArtifactOperationError } from '@sentropic/artifacts/server/outcome-contract';
import { createStagedPublication } from '../server/adapters/staged-publication.ts';
import { createPagesArtifactRoutes } from '../server/v1/artifact-routes.ts';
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
  expectedCurrentReleaseId: string | null; files: readonly StagedReleaseFile[] };

function fixture() {
  const staging = fakeStaging();
  const stagedCalls: StagedCall[] = [];
  const invoked: string[] = [];
  const calls: Array<{ tool: string; args: unknown }> = [];
  let reads = 0;
  const profile = compileArtifactsProfile({ ...RADAR_ARTIFACTS_PROFILE,
    rules: { ...RADAR_ARTIFACTS_PROFILE.rules,
      mimeTypes: [...RADAR_ARTIFACTS_PROFILE.rules.mimeTypes, 'image/png'] },
    profileRevisionId: 'pages-artifacts.v2', resultEnvelopeVersion: 2, requireExpectedCurrentReleaseId: true,
    selectedCapabilities: [...new Set([...RADAR_ARTIFACTS_PROFILE.selectedCapabilities,
      'artifacts_publish'] as const)] });
  const host = {
    profile, confirmation: {}, upload: {}, storageScopeId: 'pages-preprod',
    actor: async () => ({ ...actor, scopes: ['pages:artifacts:read', 'pages:artifacts:write'] }),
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
  const read = async () => { reads += 1; throw new Error('whole-body reader must not run for streamed publish'); };
  const call = (url: string, body: string) => route(new Request(url, { method: 'POST',
    headers: { 'content-type': 'application/json', origin: new URL(url).origin,
      'sec-fetch-site': 'same-origin', authorization: 'Bearer test-token' } }), read,
    () => slices(body));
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
  const payload = await oversize.json() as { result?: { isError: boolean } };
  assert.equal(payload.result?.isError, true, 'oversize publish must fail, not publish');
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
  const payload = await response.json() as { id: number; result: { isError: boolean } };
  assert.equal(payload.result.isError, true, 'an over-budget attempt must fail, not publish');
  assert.equal(f.stagedCalls.length, 0);
  assert.equal(f.staging.objects.size, 0, 'a refused attempt left a sealed staging version behind');
  assert.equal(f.staging.discarded.length, 5, 'every sealed field must be withdrawn, the last one included');
});

test('answers a refused publication variant with an error envelope, never a result', async () => {
  // N5: the failure arm of the seam outcome carries no result. A variant the
  // staged path cannot serve (here: edits) must answer an isError envelope
  // that keeps the JSON-RPC id, and must not dereference a result.
  const f = fixture();
  const body = JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'tools/call', params: {
    name: 'artifacts_publish', arguments: { artifactId: ARTIFACT, idempotencyKey: randomUUID(),
      expectedCurrentReleaseId: null, edits: [{ path: 'index.html', oldStr: 'a', newStr: 'b' }] } } });
  const response = await f.call('https://site.test/api/v1/mcp/apps/pages', body);
  assert.ok(response);
  assert.equal(response.status, 200);
  const payload = await response.json() as { id: number;
    result: { isError: boolean; structuredContent: { ok: boolean; error?: { code?: string } } } };
  assert.equal(payload.id, 12, 'the JSON-RPC id must survive a refusal');
  assert.equal(payload.result.isError, true);
  assert.equal(payload.result.structuredContent.ok, false);
  assert.ok(payload.result.structuredContent.error?.code, JSON.stringify(payload.result.structuredContent));
  assert.equal(f.stagedCalls.length, 0);
  assert.equal(f.staging.objects.size, 0, 'a refused variant left its staged archive behind');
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
