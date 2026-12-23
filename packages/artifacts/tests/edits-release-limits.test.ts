/**
 * An edited release obeys the inline limits of a full publication, whatever its size was
 * when it was published. The request is small and the release is not, so the check must
 * read sizes and never rebuild the content.
 */
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { ArtifactProviderProfile } from '../src/profile/index.js';
import { ensureSite, PARITY_PROFILE_INPUT, parityWorld, publish } from './fixtures/parity-world.js';

const html = (path: string, text: string) => ({ path, mimeType: 'text/html', text });

async function editUnder(limits: Record<string, number>, files: ReturnType<typeof html>[]) {
  const w = parityWorld();
  const artifactId = await ensureSite(w, 'edit-limits');
  expect((await publish(w, artifactId, 'base', { files })).status).toBe(201);
  const input = structuredClone(PARITY_PROFILE_INPUT) as unknown as ArtifactProviderProfile;
  Object.assign(input.operations.find((entry) => entry.operation === 'publish')!.limits, limits);
  const context = w.invocation();
  const lists = vi.spyOn(Array, 'from');
  try {
    const outcome = await w.withProfile(input).execute({ method: 'POST', path: '/publish', actorId: context.actorId,
      storageScopeId: context.storageScopeId, body: { artifactId, idempotencyKey: randomUUID(),
        edits: [{ path: 'a.html', oldStr: 'x', newStr: 'yy' }] } }, context);
    const rebuilt = lists.mock.calls.filter(([value]) => value instanceof Uint8Array).length;
    return { status: outcome.ok ? outcome.result.status : outcome.failure.publicCode, rebuilt,
      releases: (await w.publication.listReleases(artifactId)).length };
  } finally { lists.mockRestore(); }
}

describe('limits of an edited release', () => {
  // After the edit: a.html holds 5 bytes, b.html 6 (three characters of two bytes).
  const files = [html('a.html', 'x123'), html('b.html', 'ééé')];
  const accepted = { status: 201, rebuilt: 0, releases: 2 };
  const refused = { status: 'invalid_request', rebuilt: 0, releases: 1 };

  it('should accept a release at the exact limits', async () => {
    expect(await editUnder({ publishFilesMax: 2, maxDecodedFileBytes: 6, maxDecodedTotalBytes: 11 }, files))
      .toEqual(accepted);
  });
  it.each([
    ['file count', { publishFilesMax: 1 }],
    ['file size of a file that is not edited', { maxDecodedFileBytes: 5 }],
    ['total size reached by the edit', { maxDecodedTotalBytes: 10 }],
  ])('should refuse a release over the %s', async (_name, limits) => {
    expect(await editUnder(limits, files)).toEqual(refused);
  });
});
