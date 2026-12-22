import { createHttpArtifactApp, type HttpAppDeps } from '@sentropic/artifacts/http';
import { compileArtifactsProfile, createArtifactsToolExecutor } from '@sentropic/artifacts/mcp-core';
import {
  createHmacUploadPageCookieSigner, createUploadPageService, type UploadPageStore,
} from '@sentropic/artifacts/server/upload-page';
import { createPagesDeleteConfirmation } from './delete-confirmation.ts';

export function createPagesArtifactApplication(deps: HttpAppDeps, options: {
  scope: string;
  site: string;
  db: Parameters<typeof createPagesDeleteConfirmation>[0];
  uploadPages: UploadPageStore;
  cookieSecret: Uint8Array;
  s3Origin: string;
}) {
  const base = deps.profile.profile;
  const profile = compileArtifactsProfile({
    ...base,
    selectedCapabilities: [...new Set([...base.selectedCapabilities, 'artifacts_delete', 'artifacts_create_upload_page'] as const)],
    operations: [
      ...base.operations.filter((entry) => !['delete', 'create_upload_page'].includes(entry.operation)),
      { operation: 'delete', limits: { idempotencyKeyMaxUnits: 256 }, defaults: {} },
      { operation: 'create_upload_page', limits: {}, defaults: {} },
    ],
  });
  const confirmation = createPagesDeleteConfirmation(options.db, options.scope, options.site);
  const uploadPage = {
    pages: options.uploadPages, cookieSecret: options.cookieSecret, controlOrigin: options.site,
    pageBaseUrl: options.site + '/api/v1', s3Origins: [options.s3Origin],
  };
  const uploads = deps.uploads;
  if (!uploads) throw new Error('Pages upload ports are required');
  const limits = profile.operations.find(({ operation }) => operation === 'publish')!.limits;
  const signer = createHmacUploadPageCookieSigner({ secret: options.cookieSecret });
  const service = createUploadPageService({
    ...uploads, pages: uploadPage.pages, cookieSigner: signer, controlOrigin: uploadPage.controlOrigin,
    pageBaseUrl: uploadPage.pageBaseUrl, s3Origins: uploadPage.s3Origins,
    blobs: deps.publication.blobs, refs: deps.publication.refs,
    profile: { maxFiles: limits.releaseFilesMax, maxFileBytes: limits.releaseFileBytesMax,
      maxTotalBytes: limits.releaseTotalBytesMax, mimeTypes: profile.rules.mimeTypes, pathMaxBytes: profile.rules.pathMaxBytes },
    budget: { filesMax: limits.releaseFilesMax, totalBytesMax: limits.releaseTotalBytesMax },
  });
  const app = createHttpArtifactApp({
    ...deps, profile, management: { ...deps.management, confirmation: confirmation.port }, uploadPage,
  });
  return { app, profile, executor: createArtifactsToolExecutor({ app, profile }), confirmation,
    upload: { pages: uploadPage.pages, sessions: uploads.sessions, service, signer, s3Origins: uploadPage.s3Origins } };
}
