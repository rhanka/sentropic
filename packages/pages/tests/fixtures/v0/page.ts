import { pageMetaKey, releaseFileKey, userKeyFor, userPageKey } from '../../../server/adapters/s3.ts';
import type { PageMetadata, ReleaseFile } from '../../../server/ports.ts';
import type { FakeS3Store } from './s3.ts';

export async function seedV0Page(store: FakeS3Store, prefix: string, page: PageMetadata, files: readonly ReleaseFile[]) {
  const { id, releaseId, title, createdAt, ownerIss, ownerSub } = page;
  for (const { path, bytes, mime } of files) {
    await store.put(releaseFileKey(prefix, id, releaseId, path), { contentType: mime, bytes });
  }
  for (const [key, row] of [
    [pageMetaKey(prefix, id), page],
    [userPageKey(prefix, userKeyFor(ownerIss, ownerSub), id), { id, title, createdAt }],
  ] as const) {
    await store.put(key, { contentType: 'application/json', bytes: Buffer.from(JSON.stringify(row)) });
  }
}
