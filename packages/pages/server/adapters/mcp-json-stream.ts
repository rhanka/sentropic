/**
 * M4 — incremental MCP JSON publication ingestion (design r2 §4.6).
 *
 * A publication request is walked as it arrives rather than materialized:
 * declared content fields are decoded by the existing incremental decoders
 * straight into the caller's sink, so a large base64 or HTML payload is never
 * assembled, while every ordinary parameter is reconciled under the walker's
 * bounds. Field order is irrelevant — a document is bound by name — and the
 * complete document is validated before anything can commit.
 *
 * Decoded content is bounded in aggregate here, on the bytes that actually come
 * out of the decoders rather than on the declared request size.
 */

import { createBase64Decoder, createUtf8Encoder } from './content-codec.ts';
import { walkJson } from './json-token-walker.ts';

/** A publication parameter whose bytes are staged instead of assembled. */
export type ContentFieldSpec = { name: string; encoding: 'base64' | 'utf8' | 'byteArray' };

/** Consumes one content field's decoded bytes; resolves to whatever it staged. */
export type ContentSink<T> = (field: ContentFieldSpec, bytes: AsyncIterable<Uint8Array>) => Promise<T>;

export type JsonIngestLimits = {
  maxDepth?: number;
  maxKeyChars?: number;
  maxMetadataChars?: number;
  maxTokens?: number;
  maxNumberChars?: number;
  maxArrayItems?: number;
  maxStagedFields?: number;
  maxContentBytes?: number;
};

export const JSON_INGEST_LIMITS = { maxContentBytes: 16 * 1024 * 1024 } as const;

/**
 * Ingests one JSON publication request. Resolves with the assembled document
 * (content fields removed) and the staged results, in field order.
 */
export async function ingestJsonStream<T>(input: {
  bytes: AsyncIterable<Uint8Array>;
  contentFields: readonly ContentFieldSpec[];
  sink: ContentSink<T>;
  limits?: JsonIngestLimits;
  /** Leave `{ $staged: index }` markers in the document (see the walker). */
  placeholders?: boolean;
  /**
   * Consulted for every candidate content field: false means this document
   * carries no content to stage (an ordinary call), so its values are
   * assembled as ordinary members instead (M3).
   */
  active?: () => boolean;
  /** Sees every assembled object member, with its depth (see the walker). */
  observe?: (key: string, value: unknown, depth: number, container: string | undefined) => void;
}): Promise<{ document: unknown; staged: T[] }> {
  const maxContentBytes = input.limits?.maxContentBytes ?? JSON_INGEST_LIMITS.maxContentBytes;
  const fields = new Map(input.contentFields.map((field) => [field.name, field]));
  let contentBytes = 0;

  /** Counts aggregate decoded content across every field of the document. */
  const bound = (out: Uint8Array): Uint8Array => {
    contentBytes += out.byteLength;
    if (contentBytes > maxContentBytes) {
      throw new Error(`decoded content exceeds its ${maxContentBytes}-byte bound`);
    }
    return out;
  };

  const result = await walkJson<T>({
    bytes: input.bytes,
    placeholders: input.placeholders,
    ...(input.observe === undefined ? {} : { observe: input.observe }),
    limits: {
      // Forwarded one by one: the walker applies its own default to each bound
      // the caller leaves out, so an omitted limit is never a disabled one.
      maxDepth: input.limits?.maxDepth,
      maxKeyChars: input.limits?.maxKeyChars,
      maxMetadataChars: input.limits?.maxMetadataChars,
      maxTokens: input.limits?.maxTokens,
      maxNumberChars: input.limits?.maxNumberChars,
      maxArrayItems: input.limits?.maxArrayItems,
      maxStagedFields: input.limits?.maxStagedFields,
    },
    field: (key) => {
      if (input.active?.() === false) return undefined;
      const field = fields.get(key);
      if (!field || field.encoding === 'byteArray') return undefined;
      return async (chunks) => input.sink(field, decoded(field, chunks));
    },
    arrayField: (key) => {
      if (input.active?.() === false) return undefined;
      const field = fields.get(key);
      if (!field || field.encoding !== 'byteArray') return undefined;
      return async (chunks) => input.sink(field, byteArrayChunks(chunks));
    },
  });

  /** Decodes one string field's chunks through its incremental decoder. */
  async function* decoded(field: ContentFieldSpec, chunks: AsyncIterable<string>): AsyncIterable<Uint8Array> {
    const decoder = field.encoding === 'base64' ? createBase64Decoder() : createUtf8Encoder();
    for await (const chunk of chunks) {
      const out = bound(decoder.write(chunk));
      if (out.byteLength > 0) yield out;
    }
    const tail = bound(decoder.end());
    if (tail.byteLength > 0) yield tail;
  }

  /** Packs streamed byte-array numbers into bounded batches for the sink. */
  async function* byteArrayChunks(chunks: AsyncIterable<number>): AsyncIterable<Uint8Array> {
    let batch = new Uint8Array(64 * 1024);
    let filled = 0;
    for await (const value of chunks) {
      if (filled === batch.byteLength) {
        yield bound(batch);
        batch = new Uint8Array(64 * 1024);
        filled = 0;
      }
      batch[filled] = value;
      filled += 1;
    }
    if (filled > 0) yield bound(batch.subarray(0, filled));
  }

  return { document: result.document, staged: result.streamed };
}
