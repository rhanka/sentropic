/**
 * More fixed command hashes: the forms of a number, and a digest computed again from a command.
 * Like those of `command-hash-fixed.test.ts`, they come from the code before content was kept as
 * bytes (9849ebcb4), and must never be edited.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { compileArtifactsProfile, RADAR_ARTIFACTS_PROFILE } from '../src/profile/index.js';
import { commandDigest, createArtifactCommand, createRadarKeyDerivation } from '../src/server/command-identity.js';

const artifactId = '123e4567-e89b-12d3-a456-426614174000';
const host = { storageScopeId: 'scope-1', actorId: 'user-sub-1' };
const profile = compileArtifactsProfile(RADAR_ARTIFACTS_PROFILE);
const command = (content: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  createArtifactCommand(profile, 'artifacts_publish', { artifactId, idempotencyKey: 'client-key-1',
    files: [{ path: 'index.html', mimeType: 'text/html', ...content }], ...extra }, host,
  createRadarKeyDerivation({ storageScopeId: host.storageScopeId, actorIds: [host.actorId] }));
const canonical = (bytes: string, releaseProfile = '{}', provenance = '{"kind":"inline-original"}') =>
  `{"operation":"publish","payload":{"artifactId":"${artifactId}",` +
  `"files":[{"bytes":[${bytes}],"mimeType":"text/html","path":"index.html"}],` +
  `"profile":${releaseProfile},"provenance":${provenance}},"scopeBinding":"scope-1"}`;
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

describe('fixed command hashes of other forms', () => {
  it('should keep the hash of bytes sent as -0, 1e2 and 1.0', () => {
    const digest = 'c8fc2ee9af369df53b04d8aee30b8333273ea1cb053dbc59c161198c0547daaa';
    expect(sha256(canonical('0,100,1'))).toBe(digest);
    expect(command({ bytes: JSON.parse('[-0,1e2,1.0]') }).identity.commandHash).toBe(digest);
  });

  it('should keep the hash of the same numbers in a profile', () => {
    const digest = '481dd978b51f9b8475affabcf34d32fb0500bba49e54b0b4d40a83674e2dfefc';
    expect(sha256(canonical('97', '{"a":0,"b":100,"c":1,"d":1e+21}'))).toBe(digest);
    expect(command({ text: 'a' }, { profile: JSON.parse('{"d":1e21,"c":1.0,"b":1e2,"a":-0}') }).identity.commandHash).toBe(digest);
  });

  it('should keep the digest computed again from a command with another source', () => {
    const digest = '3554c2ae64902751cf868b89e26c272ed23af9aa4f160d5f77a9ebc0c84921d8';
    const { operation, scopeBinding, payload, identity } = command({ text: '<h1>' });
    const source = { kind: 'base-commit', commit: 'x' };
    expect(sha256(canonical('60,104,49,62', '{}', '{"commit":"x","kind":"base-commit"}'))).toBe(digest);
    expect(commandDigest({ operation, scopeBinding, payload: { ...payload, provenance: source } })).toBe(digest);
    expect(commandDigest({ operation, scopeBinding, payload })).toBe(identity.commandHash);
    expect(commandDigest([(payload.files as { bytes: unknown }[])[0].bytes])).toBe(sha256('[[60,104,49,62]]'));
  });

  it.each([['a high', 'a\ud83c'], ['a low', '\udfe0a']])('should refuse %s lone surrogate in a text', (_name, text) => {
    expect(() => command({ text })).toThrowError(expect.objectContaining({ category: 'invalid_request', status: 400 }));
  });

  it('should report a derivation that does not match the profile before the arguments', () => {
    expect(() => createArtifactCommand(profile, 'artifacts_publish', {}, host,
      { algorithm: 'other', derive: () => { throw new Error('unused'); } } as never)).toThrowError('profile/derivation mismatch');
  });
});
