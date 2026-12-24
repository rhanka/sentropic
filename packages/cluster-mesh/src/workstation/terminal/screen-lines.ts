import { SHA256 } from "@stablelib/sha256";
import type { ScreenFrame } from "./screen-shadow.js";

const encoder = new TextEncoder();
const hex = (bytes: Uint8Array) => Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
// Only styling, cursor visibility, bracketed paste and synchronized output
// can be ignored here. Any other terminal control makes the proof unavailable.
const passive = /\x1b\[(?:[0-9;:]*m|\?(?:25|2004|2026)[hl])/g;

/** Constant space. Stop tracking as soon as a complete paint cannot fit. */
export class ScreenLines {
  readonly #hash = new SHA256();
  #pendingCR = false;
  #remaining = 512 * 1024;

  append(data: string): boolean {
    if (this.#pendingCR) data = "\r" + data;
    this.#pendingCR = data.endsWith("\r");
    if (this.#pendingCR) data = data.slice(0, -1);
    const text = data.replace(passive, "").replaceAll("\r\n", "\n");
    // No overwrites, erasures, alternate screen (even transient), or
    // unpaired surrogates that UTF-8 encoding could silently replace.
    if (/[\x00-\x09\x0b-\x1f\x7f-\x9f\ud800-\udfff]/u.test(text)) return false;
    if (text.length > this.#remaining) return false;
    const bytes = encoder.encode(text);
    if ((this.#remaining -= bytes.length) < 0) return false;
    this.#hash.update(bytes);
    return true;
  }

  digest(): string | undefined {
    if (this.#pendingCR) return undefined;
    return hex(new SHA256().restoreState(this.#hash.saveState()).digest());
  }
}

/** A K-1 cursor may itself be a reset delivered before the first paint
 * byte. Compare all lines from the start, including empty and repeated
 * lines, without assuming the reader has applied any previous screen. */
export function coversAllLines(frame: ScreenFrame, above: readonly string[]): boolean {
  if (!frame.lineDigest || frame.alternate || frame.scrollRegion || frame.tail || frame.normalWrapped?.some(Boolean)) {
    return false;
  }
  const rows = [...above, ...frame.normal.slice(0, frame.cursor.y + 1)];
  const text = rows.map(row => row.replace(passive, "").replace(/\x1b\[K$/, ""));
  // A serialized row must never supply a separator of its own.
  if (text.some(line => /[\x00-\x1f\x7f-\x9f\ud800-\udfff]/u.test(line))) return false;
  return hex(new SHA256().update(encoder.encode(text.join("\n"))).digest()) === frame.lineDigest;
}
