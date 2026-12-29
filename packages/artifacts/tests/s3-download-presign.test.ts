/**
 * C8 — presigned GET for the private-files proxy (contract `private-files/1`).
 * Real SDK presigning (local, no network): the bench signer is custom, so
 * this file proves the SDK output itself fits the pattern nginx accepts.
 */
import { S3Client } from '@aws-sdk/client-s3';
import { describe, expect, it } from 'vitest';
import { createS3DownloadSigner } from '../src/adapters/s3-downloads.js';

const KEY = `artifacts/scope-a/blobs/sha256/${'a'.repeat(64)}`;
// The path and query shape of the first nginx map, copied from nginx.conf.
const CONTRACT_OBJECT = /^\/[A-Za-z0-9._/-]+\?[A-Za-z0-9._~%&=+-]+$/;

function signer(storeHost = 's3.example.test', endpoint = 'https://s3.example.test') {
  const client = new S3Client({
    region: 'us-east-1',
    endpoint,
    forcePathStyle: true,
    credentials: { accessKeyId: 'AKTEST', secretAccessKey: 'test-secret' },
  });
  return createS3DownloadSigner({ client, bucket: 'benchbucket', storeHost, storageScopeId: 'scope-a' });
}

describe('signGet', () => {
  it('signs a whole GET for 60 seconds, path and query only, inside the nginx pattern', async () => {
    const object = await signer().signGet({ key: KEY });
    expect(object).toMatch(CONTRACT_OBJECT);
    expect(object.startsWith(`/benchbucket/${KEY}?`)).toBe(true);
    expect(object).not.toContain('https://');
    expect(object).not.toContain('s3.example.test');
    expect(new URLSearchParams(object.split('?')[1]).get('X-Amz-Expires')).toBe('60');
  });

  it('signs the range, still inside the nginx pattern', async () => {
    const object = await signer().signGet({ key: KEY, range: 'bytes=2-5' });
    expect(object).toMatch(CONTRACT_OBJECT);
    expect(new URLSearchParams(object.split('?')[1]).get('X-Amz-SignedHeaders')).toContain('range');
  });

  it('signs the pinned version, still inside the nginx pattern, and refuses one that pins nothing', async () => {
    const object = await signer().signGet({ key: KEY, versionId: "3/L4kqtJl+a'(b)", range: 'bytes=2-5' });
    expect(object).toMatch(CONTRACT_OBJECT);
    expect(new URLSearchParams(object.split('?')[1]).get('versionId')).toBe("3/L4kqtJl+a'(b)");
    expect(await signer().signGet({ key: KEY })).not.toContain('versionId');
    for (const versionId of ['', 'null', 'a b']) await expect(signer().signGet({ key: KEY, versionId })).rejects.toThrow();
  });

  it('refuses keys outside the contract alphabet', async () => {
    const bad = [
      ` ${KEY}`, `${KEY} `, KEY.replace('scope-a', 'scope a'), `/${KEY}`, KEY.replace('artifacts/', 'other/'),
      KEY.replace('blobs', '../blobs'), `${KEY}?admin=1`, KEY.replace('sha256', 'sha%256'),
      'artifacts/scope-a/staging/123e4567-e89b-12d3-a456-426614174000',
      `artifacts/scope-b/blobs/sha256/${'a'.repeat(64)}`, `${KEY}/extra`,
    ];
    for (const key of bad) await expect(signer().signGet({ key })).rejects.toThrow();
  });

  it('refuses malformed ranges', async () => {
    for (const range of ['bytes=5-2', 'bytes=-1', 'bytes=1-', 'bytes=a-b', 'items=0-1', 'bytes=0-1,3-4']) {
      await expect(signer().signGet({ key: KEY, range })).rejects.toThrow();
    }
  });

  it('refuses when the signed URL host is not the store host', async () => {
    await expect(signer('other.example.test').signGet({ key: KEY })).rejects.toThrow();
  });

  it('keeps the port of the store in the host it compares, as nginx sends it', async () => {
    await expect(signer('minio:9000', 'https://minio:9000').signGet({ key: KEY })).resolves.toMatch(CONTRACT_OBJECT);
    await expect(signer('minio', 'https://minio:9000').signGet({ key: KEY })).rejects.toThrow();
  });

  it('refused signing leaks no address or credential in the error', async () => {
    const error = await signer('other.example.test').signGet({ key: KEY })
      .then(() => null, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).not.toMatch(/X-Amz|AKTEST|test-secret/);
    expect(String(error)).not.toContain('other.example.test');
  });
});
