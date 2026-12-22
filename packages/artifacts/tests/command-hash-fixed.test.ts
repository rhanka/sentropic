/**
 * Fixed `commandHash` values. A retry of a stored command is refused when its hash
 * changes, so these digests must never be edited: a red test here means the codec moved.
 * `canonical` is the exact text the digest covers; bytes are always a list of integers in it.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { compileArtifactsProfile, RADAR_ARTIFACTS_PROFILE } from '../src/profile/index.js';
import { createArtifactCommand, createRadarKeyDerivation } from '../src/server/command-identity.js';

const artifactId = '123e4567-e89b-12d3-a456-426614174000';
const uploadId = '223e4567-e89b-12d3-a456-426614174000';
const releaseId = '323e4567-e89b-12d3-a456-426614174000';
const host = { storageScopeId: 'scope-1', actorId: 'user-sub-1' };
const profile = compileArtifactsProfile({ ...RADAR_ARTIFACTS_PROFILE,
  selectedCapabilities: [...RADAR_ARTIFACTS_PROFILE.selectedCapabilities, 'artifacts_list_versions',
    'artifacts_get_source', 'artifacts_revert', 'artifacts_publish_bundle', 'artifacts_publish_bundle_v2'],
  operations: [...RADAR_ARTIFACTS_PROFILE.operations,
    { operation: 'publish_bundle', limits: { idempotencyKeyMaxUnits: 256 }, defaults: { profile: {} } },
    { operation: 'publish_bundle_v2', limits: { idempotencyKeyMaxUnits: 256 }, defaults: { profile: {} } }] });
const hash = (operation: string, args: Record<string, unknown>) => createArtifactCommand(profile,
  `artifacts_${operation}`, { artifactId, idempotencyKey: 'client-key-1', ...args }, host,
  createRadarKeyDerivation({ storageScopeId: host.storageScopeId, actorIds: [host.actorId] })).identity.commandHash;
const html = (content: Record<string, unknown>) => ({ path: 'index.html', mimeType: 'text/html', ...content });
const text = (operation: string, payload: string) =>
  `{"operation":"${operation}","payload":{${payload}},"scopeBinding":"scope-1"}`;
const publishText = (files: string) => text('publish',
  `"artifactId":"${artifactId}","files":[${files}],"profile":{},"provenance":{"kind":"inline-original"}`);
const entry = (bytes: string) => `{"bytes":[${bytes}],"mimeType":"text/html","path":"index.html"}`;
// More than one 64 KiB piece of canonical text, every byte value, no aligned period.
const large = Array.from({ length: 200_003 }, (_, i) => (i * 7 + (i >> 8)) % 256);

const cases: { name: string; operation: string; args: Record<string, unknown>; canonical: string; digest: string }[] = [
  { name: 'a text', operation: 'publish', args: { files: [html({ text: '<h1>' })] },
    canonical: publishText(entry('60,104,49,62')), digest: 'e3bc8e9712d629a813f14573d2abf6b8b3b8f9ed725236170cd36465092f2736' },
  { name: 'a list of bytes', operation: 'publish', args: { files: [html({ bytes: [0, 9, 10, 99, 100, 255] })] },
    canonical: publishText(entry('0,9,10,99,100,255')), digest: 'e2ac26c3d46e958ca89894c97a7f186f59692aeef74d193ad3e4ccb64bab9a38' },
  { name: 'an empty text', operation: 'publish', args: { files: [html({ text: '' })] },
    canonical: publishText(entry('')), digest: 'a925b572e336aa4aad665642ba146db8e97c5b9e2d81ed02b5e6c0d7f5e1b80a' },
  { name: 'an empty list of bytes', operation: 'publish', args: { files: [html({ bytes: [] })] },
    canonical: publishText(entry('')), digest: 'a925b572e336aa4aad665642ba146db8e97c5b9e2d81ed02b5e6c0d7f5e1b80a' },
  { name: 'a text with non-Latin characters', operation: 'publish', args: { files: [html({ text: 'é界🏠' })] },
    canonical: publishText(entry('195,169,231,149,140,240,159,143,160')), digest: '1807426edff7d2f4d38fa8bea47a88f546669844efcf3ef3d478a2e15c27c8c0' },
  { name: 'several files, a profile and metadata', operation: 'publish',
    args: { title: 'Été "🏠"\n', profile: { z: 1.5, a: null, '10': true, '2': 'é' }, expectedCurrentReleaseId: releaseId,
      files: [html({ text: 'b' }), { path: 'a.css', mimeType: 'text/css', bytes: [97] }] },
    canonical: text('publish', `"artifactId":"${artifactId}","expectedCurrentReleaseId":"${releaseId}",` +
      `"files":[${entry('98')},{"bytes":[97],"mimeType":"text/css","path":"a.css"}],` +
      '"profile":{"10":true,"2":"é","a":null,"z":1.5},"provenance":{"kind":"inline-original"},"title":"Été \\"🏠\\"\\n"'),
    digest: '9bc35bac378da87579b94949bfa1895920170924126c6ca6bf9e2c34dc710056' },
  { name: 'a large list of bytes', operation: 'publish', args: { files: [html({ bytes: large })] },
    canonical: publishText(entry(large.join(','))), digest: '193618c0466d79833718cf94c64a3fb6e12a5885dc3a0d89310e76d8961922aa' },
  { name: 'edits', operation: 'publish',
    args: { edits: [{ path: 'index.html', oldStr: 'a"b', newStr: 'é界' }] },
    canonical: text('publish', `"artifactId":"${artifactId}","edits":[{"newStr":"é界","oldStr":"a\\"b","path":"index.html"}],` +
      '"profile":{},"provenance":{"kind":"inline-original"}'), digest: 'dd906ad7dd9d682288d244461768db7e65eef0ea55d467365a1cdf886d4310d5' },
  { name: 'a bundle', operation: 'publish_bundle',
    args: { expectedCurrentReleaseId: null, files: [html({ text: '<h1>' })], assets: [{ path: 'a.png', uploadId }] },
    canonical: text('publish_bundle', `"artifactId":"${artifactId}","assets":[{"path":"a.png","uploadId":"${uploadId}"}],` +
      `"expectedCurrentReleaseId":null,"files":[${entry('60,104,49,62')}],"profile":{},"provenance":{"kind":"inline-original"}`),
    digest: 'd4e78f0faca8f06e00dd3293cf57e97f4254e165fd29cb07cd18830e137109ac' },
  { name: 'a v2 bundle', operation: 'publish_bundle_v2',
    args: { expectedCurrentReleaseId: releaseId, keepUnmodifiedPaths: true, files: [html({ bytes: [60, 104, 49, 62] })],
      assets: [{ path: 'b.css', carryFromReleaseId: releaseId, sourcePath: 'c.css' }] },
    canonical: text('publish_bundle_v2', `"artifactId":"${artifactId}",` +
      `"assets":[{"carryFromReleaseId":"${releaseId}","path":"b.css","sourcePath":"c.css"}],` +
      `"expectedCurrentReleaseId":"${releaseId}","files":[${entry('60,104,49,62')}],"keepUnmodifiedPaths":true,` +
      '"profile":{},"provenance":{"kind":"inline-original"}'), digest: 'c71e75ffa14f2eab41ada772736c0a608ad62590aa8ca7cc5cf1ad6a0d5e20a5' },
];

describe('fixed command hashes', () => {
  it.each(cases)('should keep the hash of $name', ({ operation, args, canonical, digest }) => {
    expect(createHash('sha256').update(canonical, 'utf8').digest('hex')).toBe(digest);
    expect(hash(operation, args)).toBe(digest);
  });
});
