/**
 * Private files through nginx (contract `private-files/1`) — presigned GET signer.
 *
 * Beside the presigned PUT signer of `s3-uploads.ts`, over an injected
 * client built by the host with the reader credentials (path style, see
 * the Pages server): this module never reads env or connects. A signed GET
 * is valid 60 seconds; a range is part of the signature. Only the path and
 * query leave this module — never a host — and only when the signed URL
 * host is the installation store host and the result fits the contract
 * pattern nginx accepts. Keys keep the contract alphabet
 * (`artifacts/<scope>/blobs/sha256/<hex>`), so no character needs encoding
 * for the proxy to accept the address.
 */
import { GetObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { isImmutableVersionId } from '../content/versioned-ref.js';

export interface S3DownloadSignerOptions {
  client: S3Client;
  bucket: string;
  /** The one storage scope this signer may sign keys for; any other scope is refused. */
  storageScopeId: string;
  /** `$store_host` of `installation.conf`, with its port when it is not 443; a signed URL for any other host is refused. */
  storeHost: string;
}

export interface SignGetInput {
  key: string;
  /** Signed range, `bytes=a-b` only. */
  range?: string;
  /** The version `describe()` gives for a pinned file; absent, the store serves its current object. */
  versionId?: string;
}

export interface DownloadSignerPort {
  /** Signed path and query (never a host), valid 60 seconds. */
  signGet(input: SignGetInput): Promise<string>;
}

export const DOWNLOAD_EXPIRES_SECONDS = 60;

const BLOB_KEY_PATTERN = /^artifacts\/([A-Za-z0-9_-]+)\/blobs\/sha256\/[0-9a-f]{64}$/;
const RANGE_PATTERN = /^bytes=(\d+)-(\d+)$/;
// The path and query shape of the first nginx map (contract section 2).
const CONTRACT_OBJECT = /^\/[A-Za-z0-9._/-]+\?[A-Za-z0-9._~%&=+-]+$/;

function assertDownloadKey(key: string, storageScopeId: string): void {
  const found = BLOB_KEY_PATTERN.exec(key);
  if (found === null || found[1] !== storageScopeId) {
    throw new Error('invalid download key for a signed GET');
  }
}

function assertRange(range: string): void {
  const found = RANGE_PATTERN.exec(range);
  const start = found === null ? Number.NaN : Number(found[1]);
  const end = found === null ? Number.NaN : Number(found[2]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) {
    throw new Error('invalid signed range for a download');
  }
}

/** Create a presigned-GET signer over an injected reader client. */
export function createS3DownloadSigner(options: S3DownloadSignerOptions): DownloadSignerPort {
  return {
    async signGet(input) {
      assertDownloadKey(input.key, options.storageScopeId);
      if (input.range !== undefined) assertRange(input.range);
      if (input.versionId !== undefined && !isImmutableVersionId(input.versionId)) {
        throw new Error('invalid version for a signed GET');
      }
      const command = new GetObjectCommand({
        Bucket: options.bucket,
        Key: input.key,
        ...(input.range === undefined ? {} : { Range: input.range }),
        ...(input.versionId === undefined ? {} : { VersionId: input.versionId }),
      });
      const url = await getSignedUrl(options.client, command, {
        expiresIn: DOWNLOAD_EXPIRES_SECONDS,
        ...(input.range === undefined ? {} : { signableHeaders: new Set(['range']) }),
      });
      const parsed = new URL(url);
      if (parsed.host !== options.storeHost) {
        throw new Error('signed download URL host is not the store host');
      }
      const object = `${parsed.pathname}${parsed.search}`;
      if (!CONTRACT_OBJECT.test(object)) {
        throw new Error('signed download address is outside the proxy contract');
      }
      return object;
    },
  };
}
