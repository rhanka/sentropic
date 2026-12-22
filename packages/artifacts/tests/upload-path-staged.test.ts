/** A path that is already staged is refused with that reason, and the upload can be committed under another path. */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { ArtifactProviderProfile } from '../src/profile/index.js';
import { projectArtifactMcpOutcome } from '../src/server/outcome-projection.js';
import { stagingKey } from '../src/server/uploads.js';
import { ensureSite, PARITY_PROFILE_INPUT } from './fixtures/parity-world.js';
import { createTransportWorld } from './fixtures/transport-world.js';

const PATH_CONSTRAINT = 'staged_files_artifact_id_path_key';
const bytes = new TextEncoder().encode('<p>one</p>');

/** One file waits in the staging store; `failure` is what PostgreSQL answers when `taken.html` is staged. */
async function world(failure: Record<string, unknown>) {
  const input = structuredClone(PARITY_PROFILE_INPUT) as unknown as ArtifactProviderProfile;
  const add = { artifacts_create_upload: { operation: 'create_upload', limits: {}, defaults: {} },
    artifacts_commit_upload: { operation: 'commit_upload', limits: { idempotencyKeyMaxUnits: 256 }, defaults: { profile: {} } } };
  const profile = { ...input, selectedCapabilities: [...new Set([...input.selectedCapabilities, ...Object.keys(add)])],
    operations: [...input.operations.filter(({ operation }) => !['create_upload', 'commit_upload'].includes(operation)),
      ...Object.values(add)] } as ArtifactProviderProfile;
  const w = createTransportWorld(['alice'], 'scope-l6', { profile });
  const record = w.uploadSessions.recordStagedFile.bind(w.uploadSessions);
  w.uploadSessions.recordStagedFile = async (file) => {
    if (file.path === 'taken.html') throw Object.assign(new Error('duplicate key value violates a constraint'), failure);
    return record(file);
  };
  const artifactId = await ensureSite(w, 'staged');
  const created = await w.mcp.invoke({ tool: 'artifacts_create_upload', invocation: w.invocation('alice'),
    args: { artifactId, mimeType: 'text/html', maxSize: bytes.length } });
  const { uploadId } = created.body as { uploadId: string };
  await w.uploadStaging.put(stagingKey('scope-l6', uploadId), bytes);
  return (path: string) => w.mcp.execute({ tool: 'artifacts_commit_upload', invocation: w.invocation('alice'), args: {
    artifactId, uploadId, path, mimeType: 'text/html', size: bytes.length, idempotencyKey: `commit-${path}`,
    digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}` } });
}

describe('commit of an upload on a path that is already staged', () => {
  it('should give that reason and accept the same upload under another path', async () => {
    const commit = await world({ code: '23505', constraint: PATH_CONSTRAINT });
    const refused = await commit('taken.html');
    expect(refused).toMatchObject({ ok: false, failure: { httpStatus: 422 } });
    expect(projectArtifactMcpOutcome(refused, 'audit')).toMatchObject({ ok: false,
      error: { code: 'verification_failed', retriable: false, details: { variant: 'path_already_staged' } } });
    expect(await commit('free.html')).toMatchObject({ ok: true, result: { status: 201 } });
  });

  it('should not give it for another constraint', async () => {
    const commit = await world({ code: '23505', constraint: 'staged_files_pkey' });
    expect(projectArtifactMcpOutcome(await commit('taken.html'), 'audit')).toMatchObject({ ok: false,
      error: { code: 'verification_failed' } });
    expect(JSON.stringify(projectArtifactMcpOutcome(await commit('taken.html'), 'audit'))).not.toContain('path_already_staged');
  });
});
