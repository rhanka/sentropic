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
export type ContentFieldSpec = { name: string; encoding: 'base64' | 'utf8' };

/** Consumes one content field's decoded bytes; resolves to whatever it staged. */
export type ContentSink<T> = (field: ContentFieldSpec, bytes: AsyncIterable<Uint8Array>) => Promise<T>;

export type JsonIngestLimits = {
  maxDepth?: number;
  maxKeyChars?: number;
  maxMetadataChars?: number;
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
}): Promise<{ document: unknown; staged: T[] }> {
  const maxContentBytes = input.limits?.maxContentBytes ?? JSON_INGEST_LIMITS.maxContentBytes;
  const fields = new Map(input.contentFields.map((field) => [field.name, field]));
  let contentBytes = 0;

  const result = await walkJson<T>({
    bytes: input.bytes,
    limits: {
      maxDepth: input.limits?.maxDepth,
      maxKeyChars: input.limits?.maxKeyChars,
      maxMetadataChars: input.limits?.maxMetadataChars,
    },
    field: (key) => {
      const field = fields.get(key);
      if (!field) return undefined;
      return async (chunks) => input.sink(field, decoded(field, chunks));
    },
  });

  /** Decodes one field's chunks, counting the aggregate decoded content. */
  async function* decoded(field: ContentFieldSpec, chunks: AsyncIterable<string>): AsyncIterable<Uint8Array> {
    const decoder = field.encoding === 'base64' ? createBase64Decoder() : createUtf8Encoder();
    const bound = (out: Uint8Array): Uint8Array => {
      contentBytes += out.byteLength;
      if (contentBytes > maxContentBytes) {
        throw new Error(`decoded content exceeds its ${maxContentBytes}-byte bound`);
      }
      return out;
    };
    for await (const chunk of chunks) {
      const out = bound(decoder.write(chunk));
      if (out.byteLength > 0) yield out;
    }
    const tail = bound(decoder.end());
    if (tail.byteLength > 0) yield tail;
  }

  return { document: result.document, staged: result.streamed };
}
