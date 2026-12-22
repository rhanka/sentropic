import type { IncomingMessage } from 'node:http';

// Pages shares its process with another function: filling the memory in one go
// would end both. Only one large body is therefore in memory at a time, and a
// JSON text is counted before JSON.parse builds its values.

/** A body above this size needs the single place; a smaller one never waits. */
export const largeBodyBytes = 1024 * 1024;
/** Values one JSON text may hold: a publication of 40 files has about a hundred. */
export const maxJsonValues = 100_000;
// The content one JSON publication may hold, text or inline `bytes: [0..255, ...]`. To change a
// limit, change it here: the count, the 413 text and the tests follow. The artifacts package turns
// every byte of content into a number several times over. Largest publications that pass ten times
// in a row, in MiB: production 3 of text or 2 of inline bytes, shared process 4 or 2. Content that
// mixes both shares one budget.
export const maxTextBytes = 3 * 1024 * 1024;
export const maxInlineBytes = 1.5 * 1024 * 1024;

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

const [quote, comma, digit0, digit9, openList, escape, closeList, openObject, closeObject, unicode] =
  Buffer.from('",09[\\]{}u');
const space = (byte: number) => byte === 0x20 || byte === 0x0a || byte === 0x0d || byte === 0x09;

/**
 * Why JSON.parse may not build this text, or undefined when it may. Works on the raw UTF-8
 * text and builds nothing: outside strings, every comma and every container that is not empty
 * announces one value. In a malformed text the count is right up to the error, where
 * JSON.parse stops too. All limits are for the whole text, not for one file.
 */
export function jsonExcess(raw: Uint8Array, maxValues = maxJsonValues, maxText = maxTextBytes, maxBytes = maxInlineBytes) {
  let values = 1;
  let text = 0;
  let bytes = 0;
  const next = (from: number) => {
    while (space(raw[from])) from += 1;
    return from;
  };
  for (let at = 0; at < raw.length; at += 1) {
    const byte = raw[at];
    if (byte === quote) {
      const start = at + 1;
      for (at = start; at < raw.length && raw[at] !== quote; at += 1) {
        if (raw[at] !== escape) continue;
        at += 1;
        if (raw[at] !== unicode) {
          text -= 1; // `\n` is one byte of text.
          continue;
        }
        // `\u00e9` is as long as the character it stands for, whatever the client's encoder.
        let code = 0;
        for (let digit = 1; digit <= 4; digit += 1) code = code * 16 + hexDigit(raw[at + digit]);
        if (Number.isNaN(code)) {
          text -= 3; // Malformed: JSON.parse refuses it.
          continue;
        }
        at += 4;
        // Two escapes that make one character: three bytes for the first, one for the second.
        const second = from === pairAt && code >= 0xdc00 && code <= 0xdfff;
        if (code >= 0xd800 && code <= 0xdbff) pairAt = at + 1;
        text -= 6 - (second || code < 0x80 ? 1 : code < 0x800 ? 2 : 3);
      }
      text += at - start;
    } else if (byte === comma) {
      values += 1;
    } else if (byte === openObject || byte === openList) {
      // Skip `12, 255, ` at the start of a list: byte values, counted apart. The first item
      // that is not an integer from 0 to 255 ends this, and the rest counts as values.
      for (let from = next(at + 1); byte === openList;) {
        let to = from;
        let value = 0;
        while (to < from + 3 && raw[to] >= digit0 && raw[to] <= digit9) value = value * 10 + raw[to++] - digit0;
        const separator = next(to);
        if (to === from || value > 255 || raw[separator] !== comma) break;
        bytes += 1;
        at = separator;
        from = next(separator + 1);
      }
      const first = raw[next(at + 1)];
      if (first !== closeList && first !== closeObject) values += 1;
    }
    if (text / maxText + bytes / maxBytes > 1) return 'json_content_too_large';
    if (values > maxValues) return 'too_many_values';
  }
}
const hexDigit = (byte: number) => {
  const lower = byte | 0x20;
  return byte >= digit0 && byte <= digit9 ? byte - digit0 : lower >= 0x61 && lower <= 0x66 ? lower - 0x57 : NaN;
};
      let pairAt = -1;
        const from = at;
