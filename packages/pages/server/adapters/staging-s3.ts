/**
 * M4 wiring — remote staging over the AWS SDK writer client (design r2
 * §4.4/§4.5), for the v1 Pages host whose S3 access already runs on the SDK.
 * One multipart upload per staged object: parts are appended one at a time,
 * the sealed version is captured at completion (with a HEAD fallback for
 * stores that do not return it), and sealed versions stream back whole or by
 * pinned range. Nothing buffers a whole staged object.
 */
import {
  AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CreateMultipartUploadCommand,
  DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, UploadPartCommand,
  type S3Client,
} from '@aws-sdk/client-s3';
import { ReadableStream } from 'node:stream/web';
import type { StagingPort } from './staging.ts';

export type S3StagingPortOptions = { client: Pick<S3Client, 'send'>; bucket: string };

const CHUNK_BYTES = 64 * 1024;

/**
 * Re-slices one answered body into bounded chunks. When a length is expected,
 * a body that carries *more* than that is an inconsistent range answer and is
 * refused instead of being silently truncated: truncation would hide an
 * oversized response behind a range that happens to start where asked.
 */
function sliced(body: AsyncIterable<Uint8Array>, limit?: number): AsyncIterable<Uint8Array> {
  return (async function* () {
    let served = 0;
    for await (const chunk of body) {
      if (!(chunk instanceof Uint8Array)) throw new Error('staged object yielded a non-byte chunk');
      if (limit === undefined) {
        for (let offset = 0; offset < chunk.byteLength; offset += CHUNK_BYTES) {
          yield chunk.subarray(offset, Math.min(offset + CHUNK_BYTES, chunk.byteLength));
        }
        continue;
      }
      if (served + chunk.byteLength > limit) {
        throw new Error(`staged range answered more than its ${limit} bytes`);
      }
      served += chunk.byteLength;
      yield chunk;
    }
    if (limit !== undefined && served !== limit) throw new Error(`staged range answered ${served} of ${limit} bytes`);
  })();
}

export function createS3StagingPort(options: S3StagingPortOptions): StagingPort {
  const { client, bucket } = options;

  const headVersion = async (key: string): Promise<string> => {
    const out = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    if (!out.VersionId || out.VersionId === 'null') {
      throw new Error(`S3 staging ${key}: bucket versioning is required for staged publications.`);
    }
    return out.VersionId;
  };

  const bodyOf = async (key: string, versionId: string, range?: { start: number; endInclusive: number }) => {
    const out = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key, VersionId: versionId,
      ...(range === undefined ? {} : { Range: `bytes=${range.start}-${range.endInclusive}` }) }));
    if (out.Body === undefined) throw new Error(`staged object ${key}@${versionId} has no body`);
    const expected = range === undefined ? undefined : range.endInclusive - range.start + 1;
    if (range !== undefined && expected !== undefined) {
      // A range answer must be self-describing and partial. A full-object
      // answer (200) or a content range naming other offsets is inconsistent
      // with what was asked, so it is refused rather than re-sliced.
      const status = out.$metadata?.httpStatusCode;
      if (status !== undefined && status !== 206) {
        throw new Error(`staged range ${key}@${versionId} answered status ${status} instead of a partial response`);
      }
      if (out.ContentRange !== undefined) {
        const match = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(out.ContentRange);
        if (!match || Number(match[1]) !== range.start || Number(match[2]) !== range.endInclusive) {
          throw new Error(`staged range ${key}@${versionId} answered content range ${out.ContentRange}`);
        }
      }
      if (out.ContentLength === undefined) {
        throw new Error(`staged range ${key}@${versionId} answered no content length`);
      }
      if (out.ContentLength !== expected) {
        throw new Error(`staged range answered ${out.ContentLength} bytes instead of ${expected}`);
      }
    }
    const body = out.Body as AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>;
    if (body instanceof ReadableStream) {
      const reader = body.getReader();
      let drained = false;
      let released = false;
      const release = (): void => { if (!released) { released = true; reader.releaseLock(); } };
      const pump = (async function* () {
        try {
          for (;;) {
            const step = await reader.read();
            if (step.done) { drained = true; return; }
            yield step.value;
          }
        } finally {
          // Every exit finalizes the reader: a consumer that stops early (a
          // failed digest, a refused range) must not leak the lock or the
          // socket, and a drained body needs no cancel.
          if (!drained) await reader.cancel().catch(() => undefined);
          release();
        }
      })();
      return { stream: sliced(pump, expected), cancel: async () => {
        if (!drained) await reader.cancel().catch(() => undefined);
        release();
      } };
    }
    const iterator = body[Symbol.asyncIterator]();
    let drained = false;
    const pump = (async function* () {
      try {
        for (;;) {
          const step = await iterator.next();
          if (step.done === true) { drained = true; return; }
          yield step.value;
        }
      } finally {
        if (!drained) await iterator.return?.().catch(() => undefined);
      }
    })();
    return {
      stream: sliced(pump, expected),
      cancel: async () => { if (!drained) await iterator.return?.().catch(() => undefined); },
    };
  };

  return {
    async open({ key, contentType }) {
      let uploadId: string | undefined;
      let settled = false;
      const parts: Array<{ PartNumber: number; ETag: string }> = [];
      const ensure = async (): Promise<string> => {
        if (uploadId !== undefined) return uploadId;
        const out = await client.send(new CreateMultipartUploadCommand({ Bucket: bucket, Key: key, ContentType: contentType }));
        if (!out.UploadId) throw new Error(`S3 multipart initiate ${key}: no UploadId returned.`);
        uploadId = out.UploadId;
        return uploadId;
      };
      return {
        async append(chunk) {
          const id = await ensure();
          const partNumber = parts.length + 1;
          const out = await client.send(new UploadPartCommand({
            Bucket: bucket, Key: key, UploadId: id, PartNumber: partNumber, Body: chunk,
          }));
          if (!out.ETag) throw new Error(`S3 UploadPart ${key}#${partNumber}: missing ETag.`);
          parts.push({ PartNumber: partNumber, ETag: out.ETag });
        },
        async commit() {
          if (parts.length === 0) {
            const out = await client.send(new PutObjectCommand({
              Bucket: bucket, Key: key, Body: new Uint8Array(0), ContentType: contentType,
            }));
            settled = true;
            return { versionId: out.VersionId && out.VersionId !== 'null' ? out.VersionId : await headVersion(key) };
          }
          const id = await ensure();
          const out = await client.send(new CompleteMultipartUploadCommand({
            Bucket: bucket, Key: key, UploadId: id, MultipartUpload: { Parts: parts },
          }));
          settled = true;
          return { versionId: out.VersionId && out.VersionId !== 'null' ? out.VersionId : await headVersion(key) };
        },
        async abort() {
          if (settled || uploadId === undefined) return;
          settled = true;
          await client.send(new AbortMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: uploadId }))
            .catch(() => undefined);
        },
      };
    },
    async openSealed({ key, versionId }) {
      return (await bodyOf(key, versionId)).stream;
    },
    async openRange({ key, versionId, start, endInclusive }) {
      const opened = await bodyOf(key, versionId, { start, endInclusive });
      return { byteLength: endInclusive - start + 1, stream: opened.stream, cancel: opened.cancel };
    },
    async discard({ key, versionId }) {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key,
        ...(versionId === undefined ? {} : { VersionId: versionId }) }));
    },
  };
}
