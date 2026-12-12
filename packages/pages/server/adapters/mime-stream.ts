/**
 * M4 wiring — streaming MIME validation for staged content.
 *
 * The streaming equivalent of the artifacts package `validateFileBytes` for
 * bytes that pass through staging: strict UTF-8 for text types, root and
 * forbidden-content scan for SVG, magic-byte prefix for binary types. The
 * wrapper yields the source unchanged while checking it and holds at most a
 * 12-byte head or a short SVG tail, never the file.
 */
import { TEXT_MIME_RE, validateFileBytes } from '@sentropic/artifacts/server/mime';

// Mirrors SVG_FORBIDDEN_RE in @sentropic/artifacts/server/mime (not exported):
// scripts, event handlers and external references are refused in SVG text.
const SVG_FORBIDDEN_RE = /<script|\son[a-z]+\s*=|href\s*=\s*["'](?!#)|xlink:href\s*=\s*["'](?!#)/i;
const SVG_TAIL_CHARS = 256;

/** Tee-validation wrapper over one byte source, decided by declared MIME. */
export async function* validatedChunks(
  mime: string, source: AsyncIterable<Uint8Array>,
): AsyncIterable<Uint8Array> {
  if (!TEXT_MIME_RE.test(mime)) {
    // Binary types: the longest signature checked anywhere is the 12-byte
    // webp/mp4/avif prefix, so a 12-byte head carries every magic rule.
    const head = new Uint8Array(12);
    let filled = 0;
    for await (const chunk of source) {
      if (filled < head.byteLength) {
        head.set(chunk.subarray(0, head.byteLength - filled), filled);
        filled = Math.min(head.byteLength, filled + chunk.byteLength);
      }
      yield chunk;
    }
    validateFileBytes(mime, head.subarray(0, filled));
    return;
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const svg = mime === 'image/svg+xml';
  let tail = '';
  let svgSeen = false;
  const scan = (piece: string) => {
    if (!svg) return;
    const window = tail + piece;
    if (/<svg[\s>]/i.test(window)) svgSeen = true;
    if (SVG_FORBIDDEN_RE.test(window)) throw new Error('SVG contains a script, event handler or external reference');
    tail = window.slice(-SVG_TAIL_CHARS);
  };
  try {
    for await (const chunk of source) {
      scan(decoder.decode(chunk, { stream: true }));
      yield chunk;
    }
    scan(decoder.decode());
  } catch (failure) {
    if (failure instanceof Error && /SVG contains/.test(failure.message)) throw failure;
    throw new Error(`text type ${mime} is not strict UTF-8`);
  }
  if (svg && !svgSeen) throw new Error('SVG has no root <svg> element');
}
