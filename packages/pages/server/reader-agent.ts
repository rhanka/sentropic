// #103 reader-agent injection, shared by the buffered legacy path and the
// streamed v1 path. Where the tag goes and how it is encoded are decided from
// a bounded, proven head prefix only, so a multi-MB body is never buffered
// whole and a slow reader never gains read-ahead.
import { defaultTreeAdapter } from 'parse5';
import { headPrefixProof, parseHeadPrefix } from './head-prefix.ts';

const readerAgentPath = '/_reader/agent.js';
const MIN_PREFIX = 64 * 1024;
const MAX_PREFIX = 1024 * 1024;
const defaultChunkBytes = 64 * 1024;

type Encoding = { utf16?: 'utf-16le' | 'utf-16be'; bom: number };

export type StreamOptions = { maxPrefixChars?: number; chunkBytes?: number };

function encodingOf(bytes: Buffer): Encoding {
  const prefix = bytes.subarray(0, 3).toString('hex');
  const utf16 = prefix.startsWith('fffe') ? 'utf-16le' : prefix.startsWith('feff') ? 'utf-16be' : undefined;
  return { utf16, bom: utf16 ? 2 : prefix === 'efbbbf' ? 3 : 0 };
}

// Preserve the original bytes. For ASCII-compatible encodings, Latin-1 gives parser offsets in bytes.
function decode(bytes: Buffer, encoding: Encoding): string {
  return encoding.utf16 ? new TextDecoder(encoding.utf16).decode(bytes) : bytes.toString('latin1', encoding.bom);
}

function plan(bytes: Buffer) {
  const encoding = encodingOf(bytes);
  const { childNodes } = parseHeadPrefix(decode(bytes, encoding));
  const root = childNodes.filter(defaultTreeAdapter.isElementNode).find((node) => node.tagName === 'html');
  const head = root?.childNodes.filter(defaultTreeAdapter.isElementNode).find((node) => node.tagName === 'head');
  const doctype = childNodes.find(defaultTreeAdapter.isDocumentTypeNode);
  const position = head?.sourceCodeLocation?.endTag?.startOffset ?? head?.sourceCodeLocation?.startTag?.endOffset ??
    root?.sourceCodeLocation?.startTag?.endOffset ?? doctype?.sourceCodeLocation?.endOffset ?? 0;
  const offset = encoding.bom + position * (encoding.utf16 ? 2 : 1);
  const tag = Buffer.from(`<script defer src="${readerAgentPath}"></script>`, encoding.utf16 ? 'utf16le' : 'ascii');
  if (encoding.utf16 === 'utf-16be') tag.swap16();
  return { offset, tag };
}

export function injectReaderAgent(bytes: Buffer): Buffer {
  const { offset, tag } = plan(bytes);
  return Buffer.concat([bytes.subarray(0, offset), tag, bytes.subarray(offset)]);
}

function* slices(bytes: Uint8Array, size: number) {
  for (let offset = 0; offset < bytes.length; offset += size) yield bytes.subarray(offset, offset + size);
}

/**
 * Streaming #103 injection: pull the source until the head prefix is proven
 * final (or the 1 MiB cap settles it), emit prefix/tag/rest in `chunkBytes`
 * slices, then forward the remainder one source chunk at a time.
 */
export async function* injectReaderAgentStream(
  source: AsyncIterable<Uint8Array>,
  options: StreamOptions = {},
): AsyncGenerator<Uint8Array> {
  const maxPrefix = options.maxPrefixChars ?? MAX_PREFIX;
  const chunkBytes = options.chunkBytes ?? defaultChunkBytes;
  const iterator = source[Symbol.asyncIterator]();
  let buffer = Buffer.alloc(0);
  let done = false;
  let threshold = Math.min(MIN_PREFIX, maxPrefix);
  try {
    for (;;) {
      const wide = encodingOf(buffer).utf16 !== undefined;
      const needed = (wide ? 2 * threshold + 2 : threshold);
      while (!done && buffer.length < needed) {
        const next = await iterator.next();
        if (next.done) { done = true; break; }
        buffer = Buffer.concat([buffer, Buffer.from(next.value.buffer, next.value.byteOffset, next.value.byteLength)]);
      }
      const { end, proven } = headPrefixProof(decode(buffer, encodingOf(buffer)));
      if (done || proven || end >= maxPrefix || threshold >= maxPrefix) break;
      threshold = Math.min(threshold * 2, maxPrefix);
    }
    const { offset, tag } = plan(buffer);
    yield* slices(buffer.subarray(0, offset), chunkBytes);
    yield tag;
    yield* slices(buffer.subarray(offset), chunkBytes);
    for (;;) {
      const next = await iterator.next();
      if (next.done) return;
      yield* slices(Buffer.from(next.value.buffer, next.value.byteOffset, next.value.byteLength), chunkBytes);
    }
  } finally {
    await iterator.return?.(undefined);
  }
}
