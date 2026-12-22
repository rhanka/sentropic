import type { IncomingMessage } from 'node:http';

// Pages shares its process with another function: filling the memory in one go
// would end both. Only one large body is therefore in memory at a time, and a
// JSON text is counted before JSON.parse builds its values.

/** A body above this size needs the single place; a smaller one never waits. */
export const largeBodyBytes = 1024 * 1024;
/** Values one JSON text may hold: a publication of 40 files has about a hundred. */
export const maxJsonValues = 100_000;
// `bytes: [0..255, ...]` is the only binary encoding of a JSON publication, so these
// numbers have their own limit. Each one takes about 25 bytes while it is parsed:
// a text of 64 MiB made of them took 1 GiB.
export const maxInlineBytes = 8 * 1024 * 1024;

/** The single place for a large body. It belongs to a request until that request is over. */
export function createBodyAdmission() {
  let holder: IncomingMessage | undefined;
  return {
    /** False when another request holds the place. A holder may ask again. */
    claim(req: IncomingMessage) {
      holder ??= req;
      return holder === req;
    },
    release(req: IncomingMessage) {
      if (holder === req) holder = undefined;
    },
  };
}

const [quote, comma, digit0, digit9, openList, escape, closeList, openObject, closeObject] =
  Buffer.from('",09[\\]{}');
const space = (byte: number) => byte === 0x20 || byte === 0x0a || byte === 0x0d || byte === 0x09;

/**
 * Why JSON.parse may not build this text, or undefined when it may. Works on the raw UTF-8
 * text and builds nothing: outside strings, every comma and every container that is not empty
 * announces one value. In a malformed text the count is right up to the error, where
 * JSON.parse stops too. Both limits are for the whole text, not for one file.
 */
export function jsonExcess(text: Uint8Array, maxValues = maxJsonValues, maxBytes = maxInlineBytes) {
  let values = 1;
  let inline = 0;
  const next = (from: number) => {
    while (space(text[from])) from += 1;
    return from;
  };
  for (let at = 0; at < text.length; at += 1) {
    const byte = text[at];
    if (byte === quote) {
      for (at += 1; at < text.length && text[at] !== quote; at += 1) if (text[at] === escape) at += 1;
    } else if (byte === comma) {
      values += 1;
    } else if (byte === openObject || byte === openList) {
      // Skip `12, 255, ` at the start of a list: byte values, counted on their own. The first
      // item that is not an integer from 0 to 255 ends this, and the rest counts as values.
      for (let from = next(at + 1); byte === openList;) {
        let to = from;
        let value = 0;
        while (to < from + 3 && text[to] >= digit0 && text[to] <= digit9) value = value * 10 + text[to++] - digit0;
        const separator = next(to);
        if (to === from || value > 255 || text[separator] !== comma) break;
        inline += 1;
        at = separator;
        from = next(separator + 1);
      }
      const first = text[next(at + 1)];
      if (first !== closeList && first !== closeObject) values += 1;
    }
    if (inline > maxBytes) return 'inline_bytes_too_large';
    if (values > maxValues) return 'too_many_values';
  }
}
