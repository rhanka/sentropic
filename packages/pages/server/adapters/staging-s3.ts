/**
 * M4 wiring — remote staging over the AWS SDK writer client (design r2
 * §4.4/§4.5), for the v1 Pages host whose S3 access already runs on the SDK.
 * One multipart upload per staged object: parts are appended one at a time,
 * the sealed version is the one the completion answer names (never a HEAD of
 * the key, which a concurrent write would misattribute), and sealed versions
 * stream back whole or by pinned range. Nothing buffers a whole staged object.
 */
import {
  AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CreateMultipartUploadCommand,
  DeleteObjectCommand, GetObjectCommand, PutObjectCommand, UploadPartCommand,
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

  /**
   * The version a write captured, as the answer itself names it (M14). A HEAD
   * follow-up would attribute whatever version the key carries *now* — a
   * concurrent write, or a later one — to this attempt, which is exactly the
   * identity the withdrawal of an exact version must not guess.
   */
  const requireVersion = (key: string, operation: string, versionId: string | undefined): string => {
    if (!versionId || versionId === 'null') {
      throw new Error(`S3 ${operation} ${key}: the answer names no version; ` +
        'bucket versioning is required for staged publications.');
    }
    return versionId;
  };

  /**
   * One open answer body, closable on every exit. The wrapper owns the reader
   * (or iterator) lock: a consumer that stops early, a refused answer and a
   * failed drain all finalize it exactly once, so no answer outlives its call.
   */
  const openBody = (body: AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>) => {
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
          if (!drained) await reader.cancel().catch(() => undefined);
          release();
        }
      })();
      return { stream: pump as AsyncIterable<Uint8Array>, cancel: async () => {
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
    return { stream: pump as AsyncIterable<Uint8Array>,
      cancel: async () => { if (!drained) await iterator.return?.().catch(() => undefined); } };
  };

  const bodyOf = async (key: string, versionId: string, signal?: AbortSignal,
    range?: { start: number; endInclusive: number }) => {
    const out = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key, VersionId: versionId,
      ...(range === undefined ? {} : { Range: `bytes=${range.start}-${range.endInclusive}` }) }),
      { abortSignal: signal });
    if (out.Body === undefined) throw new Error(`staged object ${key}@${versionId} has no body`);
    // The body is opened before the answer is judged, so every rejection below
    // can close it: a metadata-only refusal must not leave the socket or the
    // reader lock behind.
    const opened = openBody(out.Body as AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>);
    const expected = range === undefined ? undefined : range.endInclusive - range.start + 1;
    try {
      if (range !== undefined && expected !== undefined) {
        // A range answer must be self-describing and partial. A full-object
        // answer, an answer that declares no status at all, one that carries no
        // content range, or one naming other offsets is inconsistent with what
        // was asked, so it is refused rather than re-sliced.
        const status = out.$metadata?.httpStatusCode;
        if (status !== 206) {
          throw new Error(`staged range ${key}@${versionId} answered ${
            status === undefined ? 'no status' : `status ${status}`} instead of a partial response`);
        }
        const contentRange = out.ContentRange;
        if (contentRange === undefined) {
          throw new Error(`staged range ${key}@${versionId} answered no content range`);
        }
        const match = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(contentRange);
        if (!match || Number(match[1]) !== range.start || Number(match[2]) !== range.endInclusive) {
          throw new Error(`staged range ${key}@${versionId} answered content range ${contentRange}`);
        }
        if (out.ContentLength === undefined) {
          throw new Error(`staged range ${key}@${versionId} answered no content length`);
        }
        if (out.ContentLength !== expected) {
          throw new Error(`staged range answered ${out.ContentLength} bytes instead of ${expected}`);
        }
      }
      return { stream: sliced(opened.stream, expected), cancel: opened.cancel };
    } catch (failure) {
      await opened.cancel().catch(() => undefined);
      throw failure;
    }
  };

  return {
    async open({ key, contentType, signal }) {
      let uploadId: string | undefined;
      let settled = false;
      const parts: Array<{ PartNumber: number; ETag: string }> = [];
      const ensure = async (): Promise<string> => {
        if (uploadId !== undefined) return uploadId;
        const out = await client.send(new CreateMultipartUploadCommand({ Bucket: bucket, Key: key, ContentType: contentType }),
          { abortSignal: signal });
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
          }), { abortSignal: signal });
          if (!out.ETag) throw new Error(`S3 UploadPart ${key}#${partNumber}: missing ETag.`);
          parts.push({ PartNumber: partNumber, ETag: out.ETag });
        },
        async commit() {
          if (parts.length === 0) {
            const out = await client.send(new PutObjectCommand({
              Bucket: bucket, Key: key, Body: new Uint8Array(0), ContentType: contentType,
            }), { abortSignal: signal });
            settled = true;
            return { versionId: requireVersion(key, 'PUT', out.VersionId) };
          }
          const id = await ensure();
          const out = await client.send(new CompleteMultipartUploadCommand({
            Bucket: bucket, Key: key, UploadId: id, MultipartUpload: { Parts: parts },
          }), { abortSignal: signal });
          settled = true;
          return { versionId: requireVersion(key, 'multipart completion', out.VersionId) };
        },
        async abort() {
          if (settled || uploadId === undefined) return;
          settled = true;
          // Aborting is the cleanup of an accepted cancellation: it is sent
          // without the attempt signal, which may already be aborted.
          await client.send(new AbortMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: uploadId }))
            .catch(() => undefined);
        },
      };
    },
    async openSealed({ key, versionId, signal }) {
      return (await bodyOf(key, versionId, signal)).stream;
    },
    async openRange({ key, versionId, start, endInclusive, signal }) {
      const opened = await bodyOf(key, versionId, signal, { start, endInclusive });
      return { byteLength: endInclusive - start + 1, stream: opened.stream, cancel: opened.cancel };
    },
    async discard({ key, versionId, signal }) {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key,
        ...(versionId === undefined ? {} : { VersionId: versionId }) }), { abortSignal: signal });
    },
  };
}
