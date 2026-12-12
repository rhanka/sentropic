import { createHash } from 'node:crypto';

/**
 * M4 — bounded remote staging (design r2 §4.1, §4.4, §4.7; 192 MiB rule).
 *
 * Every publication mechanism converges here: incoming bytes stream to one
 * private staging object while the SHA-256 and the byte length are computed on
 * the way through, so no whole page, archive or decoded payload is ever held in
 * memory. The writer holds one bounded part plus the chunk it is currently
 * reading, and it appends that part before reading the next chunk.
 *
 * Nothing becomes publishable on the strength of what was sent: after the
 * staging object is sealed, its exact version is read back and matched against
 * the digest and length computed on ingest. A mismatch, a short object or a
 * storage that cannot answer fails closed — an unverified reference is never
 * handed to the publication path.
 *
 * An upload that is interrupted (source error, storage refusal, or an aborted
 * attempt) aborts the staging object and never commits it, so a crash leaves an
 * unpublished staging object rather than a partially visible release.
 *
 * The storage surface is a port: this module opens no connection and reads no
 * environment.
 */

/** One multipart part, held while it is appended (§4.7: 5 MiB, one part at a time). */
export const STAGING_PART_BYTES = 5 * 1024 * 1024;

/** One private staging object bound to a single publication attempt. */
export interface StagingSession {
  /** Appends exactly these bytes. The session may copy them before resolving. */
  append(chunk: Uint8Array): Promise<void>;
  /** Seals the object and answers the immutable version it captured. */
  commit(): Promise<{ versionId: string }>;
  /** Discards the object. Called on every failure path, never after a commit. */
  abort(): Promise<void>;
}

export interface StagingPort {
  /** Opens one private, non-public staging object outside the reader surface. */
  open(input: { key: string; contentType: string; signal?: AbortSignal }): Promise<StagingSession>;
  /** Streams one sealed version back, for digest verification only. */
  openSealed(input: { key: string; versionId: string; signal?: AbortSignal }): Promise<AsyncIterable<Uint8Array>>;
  /**
   * M4 wiring — streams one inclusive byte range of a sealed version, for ZIP
   * random access over the staged archive. `byteLength` is the declared
   * length of the answered range.
   */
  openRange?(input: { key: string; versionId: string; start: number; endInclusive: number;
    signal?: AbortSignal }): Promise<{
    byteLength: number;
    stream: AsyncIterable<Uint8Array>;
    cancel?(): Promise<void>;
  }>;
  /** Deletes a staged object (one version when `versionId` is given). */
  discard?(input: { key: string; versionId?: string; signal?: AbortSignal }): Promise<void>;
}

/** The verified identity of staged content, safe to reference from a release. */
export type StagedContent = {
  key: string;
  versionId: string;
  sha256: string;
  byteLength: number;
};

export type StageOptions = {
  staging: StagingPort;
  /** Private staging key for this publication attempt. */
  key: string;
  contentType: string;
  /** Existing decoded-content limit; the body is refused beyond it. */
  maxBytes: number;
  partBytes?: number;
  signal?: AbortSignal;
};

const aborted = (signal: AbortSignal | undefined) =>
  signal?.aborted === true ? Object.assign(new Error('publication attempt aborted'), { name: 'AbortError' }) : undefined;

/**
 * Streams `source` into one sealed, verified staging object. Throws — after
 * aborting the staging object — on any limit, storage, cancellation or
 * verification failure. Nothing is returned that has not been verified.
 */
export async function stageContent(
  source: AsyncIterable<Uint8Array>,
  options: StageOptions,
): Promise<StagedContent> {
  const partBytes = Math.max(1, options.partBytes ?? STAGING_PART_BYTES);
  if (!Number.isSafeInteger(options.maxBytes) || options.maxBytes < 1) {
    throw new Error('staging requires a positive byte limit');
  }
  const signal = options.signal;
  const raise = (): void => {
    const stop = aborted(signal);
    if (stop) throw stop;
  };
  // An attempt that was cancelled on arrival opens nothing at all.
  raise();
  const session = await options.staging.open({ key: options.key, contentType: options.contentType,
    ...(signal === undefined ? {} : { signal }) });
  const hash = createHash('sha256');
  let byteLength = 0;
  // One reused part buffer: its size bounds what this writer can hold, whatever
  // the incoming chunk size is.
  const part = new Uint8Array(partBytes);
  let filled = 0;

  const flush = async () => {
    if (filled === 0) return;
    raise();
    await session.append(part.subarray(0, filled));
    filled = 0;
    // Cancellation is noticed again on the way out, so an attempt aborted
    // while its part was in flight never reaches the commit.
    raise();
  };

  try {
    for await (const chunk of source) {
      raise();
      if (!(chunk instanceof Uint8Array)) throw new Error('publication source yielded a non-byte chunk');
      let offset = 0;
      while (offset < chunk.byteLength) {
        const take = Math.min(partBytes - filled, chunk.byteLength - offset);
        if (byteLength + take > options.maxBytes) {
          throw new Error(`publication content exceeds its ${options.maxBytes}-byte limit`);
        }
        part.set(chunk.subarray(offset, offset + take), filled);
        filled += take;
        offset += take;
        byteLength += take;
        hash.update(chunk.subarray(offset - take, offset));
        if (filled === partBytes) await flush();
      }
    }
    raise();
    await flush();
    raise();
  } catch (failure) {
    await session.abort().catch(() => undefined);
    throw failure;
  }

  const sha256 = `sha256:${hash.digest('hex')}`;
  let versionId: string;
  try {
    ({ versionId } = await session.commit());
  } catch (failure) {
    await session.abort().catch(() => undefined);
    throw failure;
  }

  // From here the object is sealed: `abort()` no longer removes it, and the
  // caller has not received the reference yet, so every failure must discard
  // this exact version or the bytes become unreachable garbage.
  try {
    raise();
    await verifySealed(options.staging, { key: options.key, versionId }, { sha256, byteLength }, signal);
  } catch (failure) {
    // The attempt may be aborted at this point: withdrawing the version it
    // sealed must not be cancelled with it.
    await options.staging.discard?.({ key: options.key, versionId }).catch(() => undefined);
    throw failure;
  }
  return { key: options.key, versionId, sha256, byteLength };
}

/**
 * One streamed read-back of the sealed version. The computed digest and length
 * are the only expectations accepted: a storage that answers other bytes, a
 * shorter or longer object, or no object at all fails closed. Cancellation is
 * checked between chunks, so an aborted attempt stops reading the object it is
 * about to discard.
 */
async function verifySealed(
  staging: StagingPort,
  sealed: { key: string; versionId: string },
  expected: { sha256: string; byteLength: number },
  signal?: AbortSignal,
): Promise<void> {
  const hash = createHash('sha256');
  let byteLength = 0;
  for await (const chunk of await staging.openSealed({ ...sealed, ...(signal === undefined ? {} : { signal }) })) {
    const stop = aborted(signal);
    if (stop) throw stop;
    if (!(chunk instanceof Uint8Array)) throw new Error('sealed staging object yielded a non-byte chunk');
    hash.update(chunk);
    byteLength += chunk.byteLength;
  }
  const stop = aborted(signal);
  if (stop) throw stop;
  const sha256 = `sha256:${hash.digest('hex')}`;
  if (byteLength !== expected.byteLength) {
    throw new Error(`staged content length ${byteLength} disagrees with the ingested ${expected.byteLength} bytes`);
  }
  if (sha256 !== expected.sha256) {
    throw new Error(`staged content digest ${sha256} disagrees with the ingested digest ${expected.sha256}`);
  }
}
