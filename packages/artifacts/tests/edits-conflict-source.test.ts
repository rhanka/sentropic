/**
 * A refused edit returns the current text of the files it names. The release that became
 * current meanwhile can be of any size, so nothing else of it may leave the storage.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { ArtifactProviderProfile } from '../src/profile/index.js';
import { projectArtifactMcpOutcome } from '../src/server/outcome-projection.js';
import { ensureSite, PARITY_PROFILE_INPUT, publish } from './fixtures/parity-world.js';
import { createTransportWorld } from './fixtures/transport-world.js';

const html = (path: string, text: string) => ({ path, mimeType: 'text/html', text });
const digest = (text: string) => createHash('sha256').update(text).digest('hex');

async function conflict(edited: string, sourceTotalBytesMax?: number) {
  const input = structuredClone(PARITY_PROFILE_INPUT) as unknown as ArtifactProviderProfile;
  if (sourceTotalBytesMax !== undefined) {
    input.operations.find((entry) => entry.operation === 'get_source')!.limits.sourceTotalBytesMax = sourceTotalBytesMax;
  }
  const w = createTransportWorld(['alice'], 'scope-l6', { profile: input });
  const artifactId = await ensureSite(w, 'conflict');
  const first = await publish(w, artifactId, 'first', { files: [html('a.html', 'one')] });
  const heavy = [1, 2, 3].map((n) => String(n).repeat(60_000));
  const second = await publish(w, artifactId, 'second', { files: [html('a.html', edited),
    ...heavy.map((text, i) => html(`heavy-${i}.html`, text))] });
  expect(second.status).toBe(201);
  const reads: string[] = [];
  const getBlob = w.blobs.getBlob.bind(w.blobs);
  w.blobs.getBlob = (key) => { reads.push(key.split('/').at(-1)!); return getBlob(key); };
  const refused = await publish(w, artifactId, 'stale', {
    expectedCurrentReleaseId: (first.body as { releaseId: string }).releaseId,
    edits: [{ path: 'a.html', oldStr: 'one', newStr: 'three' }] });
  expect(refused.status).toBe(409);
  const body = refused.body as { error: string; conflict: { currentReleaseId: string; currentSource?: { files: unknown[] } } };
  expect(body.error).toBe('conflict');
  expect(body.conflict.currentReleaseId).toBe((second.body as { releaseId: string }).releaseId);
  expect(reads.filter((key) => heavy.some((text) => digest(text) === key))).toEqual([]);
  return { source: body.conflict.currentSource, editedReads: reads.filter((key) => key === digest(edited)).length };
}

describe('source of a refused edit', () => {
  it('should read only the edited files of a heavy current release', async () => {
    const { source, editedReads } = await conflict('two');
    expect(source!.files).toEqual([{ path: 'a.html', mimeType: 'text/html', size: 3,
      digest: `sha256:${digest('two')}`, text: 'two', encoding: 'utf8' }]);
    expect(editedReads).toBe(1);
  });
  it('should keep the source at the total limit of a source read', async () => {
    expect((await conflict('four', 4)).source!.files).toHaveLength(1);
  });
  it('should refuse without a source, and read none, above that limit', async () => {
    expect(await conflict('fives', 4)).toEqual({ source: undefined, editedReads: 0 });
  });
  it('should leave the caller able to recognise that conflict and read the edited files', async () => {
    const input = structuredClone(PARITY_PROFILE_INPUT) as unknown as ArtifactProviderProfile;
    input.operations.find((entry) => entry.operation === 'get_source')!.limits.sourceTotalBytesMax = 4;
    const w = createTransportWorld(['alice'], 'scope-l6', { profile: input });
    const artifactId = await ensureSite(w, 'recover');
    const release = (response: { body: unknown }) => (response.body as { releaseId: string }).releaseId;
    const paths = ['a.html', 'b.html'];
    const first = release(await publish(w, artifactId, 'first', { files: paths.map((path) => html(path, 'one')) }));
    const second = release(await publish(w, artifactId, 'second', { files: paths.map((path) => html(path, 'two')) }));
    const outcome = await w.mcp.execute({ tool: 'artifacts_publish', invocation: w.invocation('alice'), args: {
      artifactId, idempotencyKey: 'stale', expectedCurrentReleaseId: first,
      edits: paths.map((path) => ({ path, oldStr: 'one', newStr: 'three' })) } });
    const { error } = projectArtifactMcpOutcome(outcome, 'audit') as unknown as {
      error: { code: string; details: { variant: string; currentReleaseId: string } } };
    expect(error).toMatchObject({ code: 'conflict', details: { variant: 'pointer_conflict', currentReleaseId: second } });
    expect(error.details).not.toHaveProperty('currentSource');
    for (const path of paths) {
      const read = await w.mcp.invoke({ tool: 'artifacts_get_source', invocation: w.invocation('alice'),
        args: { artifactId, releaseId: error.details.currentReleaseId, paths: [path] } });
      expect((read.body as { files: unknown[] }).files).toMatchObject([{ path, text: 'two' }]);
    }
  });
});
