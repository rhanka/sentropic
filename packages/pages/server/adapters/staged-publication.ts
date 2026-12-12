/**
 * M4 wiring — the staged-content publication service (design r2 §4.4/§4.5).
 *
 * Every publication mechanism converges here: HTML uploads stream straight to
 * staging, ZIP uploads stage the archive once and extract each entry by
 * random access over the pinned archive version, and MCP content fields stage
 * as their decoders produce bytes. What leaves this service is always a
 * verified staged reference — never bytes — so no mechanism keeps a private
 * whole-body buffering model of its own.
 *
 * Staging keys are bound to one publication attempt under a private prefix
 * outside the reader surface. A failure discards whatever was staged for the
 * attempt; a successful publication discards its staging objects once the
 * destination copies exist (the caller owns that call).
 */
import { validatedChunks } from './mime-stream.ts';
import { maxFileBytes } from '../../core/src/ports/profile.ts';
import type { StagedReleaseFile } from '../ports.ts';
import type { ContentFieldSpec } from './mcp-json-stream.ts';
import { stageContent, type StagedContent, type StagingPort } from './staging.ts';
import { ZIP_LIMITS } from './zip.ts';
import { createRangeArchiveSource } from './zip-source.ts';
import { extractArchive } from './zip-yauzl.ts';

/** The request-sized staging cap was crossed: routers answer 413, as before. */
export class StagingLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StagingLimitError';
  }
}

export type StagedPublicationDeps = { staging: StagingPort; keyPrefix: string };
export type StagedPublication = ReturnType<typeof createStagedPublication>;



export function createStagedPublication(deps: StagedPublicationDeps) {
  const { staging } = deps;
  const prefix = deps.keyPrefix.replace(/\/+$/, '');
  const keyFor = (attemptId: string, name: string) => `${prefix}/${attemptId}/${name}`;

  async function stageOne(input: {
    source: AsyncIterable<Uint8Array>; attemptId: string; name: string;
    contentType: string; maxBytes: number; validateMime?: string;
  }): Promise<StagedContent> {
    const source = input.validateMime === undefined ? input.source : validatedChunks(input.validateMime, input.source);
    try {
      return await stageContent(source, {
        staging, key: keyFor(input.attemptId, input.name), contentType: input.contentType, maxBytes: input.maxBytes,
      });
    } catch (failure) {
      if (failure instanceof Error && /exceeds its \d+-byte limit/.test(failure.message)) {
        throw new StagingLimitError(failure.message);
      }
      throw failure;
    }
  }

  /** Streams one HTML upload to a single staged `index.html` reference. */
  async function stageHtml(input: {
    bytes: AsyncIterable<Uint8Array>; attemptId: string; validateMime?: boolean;
  }): Promise<StagedReleaseFile[]> {
    const staged = await stageOne({ source: input.bytes, attemptId: input.attemptId, name: 'index.html',
      contentType: 'text/html', maxBytes: ZIP_LIMITS.maxRequestBytes,
      ...(input.validateMime === true ? { validateMime: 'text/html' } : {}) });
    return [{ path: 'index.html', mime: 'text/html', size: staged.byteLength, staged }];
  }

  /** Stages a ZIP archive, then every entry by random access over its version. */
  async function stageZip(input: {
    bytes: AsyncIterable<Uint8Array>; attemptId: string; validateMime?: boolean;
  }): Promise<StagedReleaseFile[]> {
    const archive = await stageOne({ source: input.bytes, attemptId: input.attemptId, name: 'archive.zip',
      contentType: 'application/zip', maxBytes: ZIP_LIMITS.maxRequestBytes });
    if (staging.openRange === undefined) {
      await discard([archive]);
      throw new Error('staging port cannot range-read the staged archive');
    }
    const openRange = staging.openRange.bind(staging);
    const source = createRangeArchiveSource({
      reader: { open: ({ versionId, start, endInclusive }) => openRange({ key: archive.key, versionId, start, endInclusive }) },
      versionId: archive.versionId, size: archive.byteLength, maxArchiveBytes: ZIP_LIMITS.maxRequestBytes,
    });
    const files: StagedReleaseFile[] = [];
    try {
      await extractArchive(source, async (entry, bytes) => {
        let staged: StagedContent;
        try {
          staged = await stageOne({ source: bytes, attemptId: input.attemptId, name: `entry-${files.length}`,
            contentType: entry.mime, maxBytes: ZIP_LIMITS.maxFileBytes,
            ...(input.validateMime === true ? { validateMime: entry.mime } : {}) });
        } catch (failure) {
          // An entry over its unpacked budget is a bundle refusal (400), not
          // a request-size refusal: keep the message, drop the 413 class.
          if (failure instanceof StagingLimitError) throw new Error(failure.message);
          throw failure;
        }
        files.push({ path: entry.path, mime: entry.mime, size: staged.byteLength, staged });
      });
    } catch (failure) {
      await discard([...files.map((file) => file.staged), archive]);
      throw failure;
    }
    await discard([archive]);
    return files;
  }

  /** Stages one decoded MCP content field; the sink seam for ingestJsonStream. */
  async function stageField(input: {
    field: ContentFieldSpec; bytes: AsyncIterable<Uint8Array>; attemptId: string; index: number;
  }): Promise<StagedContent> {
    return stageOne({ source: input.bytes, attemptId: input.attemptId, name: `field-${input.index}`,
      contentType: 'application/octet-stream', maxBytes: maxFileBytes });
  }

  /**
   * Streaming equivalent of the artifacts package `validateFileBytes`, for a
   * file whose MIME type is only known after staging (MCP inline files):
   * strict UTF-8 for text types, root/forbidden scan for SVG, magic prefix
   * for binary types — while holding at most a 12-byte head or a short SVG
   * tail, never the file.
   */
  async function validateStagedMime(file: { mime: string; staged: StagedContent }): Promise<void> {
    const sealed = await staging.openSealed({ key: file.staged.key, versionId: file.staged.versionId });
    for await (const _chunk of validatedChunks(file.mime, sealed)) { /* drain through the validator */ }
  }

  /**
   * Reads one staged object back into memory, bounded by its staged length
   * (itself capped at staging time). Only the MCP seam's asset/edit fallback
   * uses this, to restore inline contents for the existing resolution path.
   */
  async function readStaged(staged: StagedContent): Promise<Uint8Array> {
    const parts: Uint8Array[] = [];
    let total = 0;
    for await (const chunk of await staging.openSealed({ key: staged.key, versionId: staged.versionId })) {
      total += chunk.byteLength;
      if (total > staged.byteLength) throw new Error(`staged object ${staged.key} answered more than its ${staged.byteLength} bytes`);
      parts.push(chunk);
    }
    if (total !== staged.byteLength) throw new Error(`staged object ${staged.key} answered ${total} of ${staged.byteLength} bytes`);
    return new Uint8Array(Buffer.concat(parts, total));
  }

  /** Best-effort removal of staged objects; lifecycle reclaim is the backstop. */
  async function discard(files: readonly StagedContent[]): Promise<void> {
    if (staging.discard === undefined) return;
    for (const file of files) {
      await staging.discard({ key: file.key, versionId: file.versionId }).catch(() => undefined);
    }
  }

  return { stageHtml, stageZip, stageField, validateStagedMime, readStaged, discard };
}
