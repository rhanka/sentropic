/**
 * M3 — slow readers stay inside the streaming allowance (design r2 §4.7).
 *
 * The served body is pulled, never pushed: a slow consumer advances the
 * upstream at most one chunk ahead, and no chunk exceeds the byte budget.
 * Peak retention is therefore one chunk, not the object.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createContentHandler } from '../src/content/handler.js';
import { createHmacGrantSigner } from '../src/content/grants.js';
import { grantCookie } from '../src/content/headers.js';
import type { VersionedBlobReader } from '../src/content/versioned-ref.js';
import type { AclStore } from '../src/server/access.js';
import type { LifecycleService } from '../src/server/lifecycle.js';

const ARTIFACT = '33333333-3333-4333-8333-333333333333';
const RELEASE = '44444444-4444-4444-8444-444444444444';
const BASE = 'content.example.test';
const HOST = `${ARTIFACT}.${BASE}`;
const CHUNK = 64 * 1024;
const TOTAL = 16 * CHUNK;

describe('slow-reader memory bound', () => {
  it('pulls one chunk at a time and never exceeds the byte budget', async () => {
    const digest = `sha256:${createHash('sha256').update('synthetic').digest('hex')}`;
    const big = new Uint8Array(TOTAL).fill(7);
    let pulled = 0;
    let consumed = 0;
    let readAhead = 0;
    const chunks: number[] = [];
    const versions: VersionedBlobReader = {
      async *openVersionStream() {
        for (let offset = 0; offset < TOTAL; offset += CHUNK) {
          pulled += 1;
          readAhead = Math.max(readAhead, pulled - consumed);
          yield big.subarray(offset, offset + CHUNK);
        }
      },
    };
    const signer = createHmacGrantSigner({ secret: 'd'.repeat(64) });
    const handler = createContentHandler({
      acls: { getArtifactAcl: async () => ({ ownerId: 'reader', storageScopeId: 'scope-1', grants: [] }) } as unknown as AclStore,
      lifecycle: { stateOf: async () => 'active', canRead: () => true } as unknown as LifecycleService,
      publication: {
        getCurrent: async () => ({ releaseId: RELEASE, manifest: JSON.stringify({ artifactId: ARTIFACT,
          files: [{ path: 'index.html', digest, size: TOTAL, mimeType: 'text/html', versionId: 'v1' }] }) }),
        getRelease: async () => undefined,
      },
      blobs: { getBlob: () => { throw new Error('whole-blob read'); } } as never,
      versions,
      grants: signer,
      tickets: { issue: async () => ({}), redeem: async () => ({}) } as never,
      baseDomain: BASE,
      isApprovedAccount: () => true,
    });
    const response = await handler.handle({ method: 'GET', host: HOST, path: '/index.html',
      cookie: grantCookie(signer.issue({ subjectId: 'reader', artifactId: ARTIFACT, releaseId: RELEASE }), 55) });
    expect(response.status).toBe(200);
    for await (const chunk of response.stream!) {
      chunks.push(chunk.byteLength);
      consumed += 1;
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(consumed).toBe(16);
    expect(readAhead).toBeLessThanOrEqual(1);
    expect(Math.max(...chunks)).toBeLessThanOrEqual(CHUNK);
  });
});
