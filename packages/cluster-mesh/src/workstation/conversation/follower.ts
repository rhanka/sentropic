import { HEAD_BYTES, MAX_LINE_BYTES, READ_WINDOW_BYTES, readRange, withFile, type FileIdentity, type TranscriptLine } from './transcript-file.js';

/** New complete lines, from a byte boundary. One instance, one reader. */
export class Follower {
  #offset: number;
  #parts: Buffer[] = [];
  #held = 0;
  #head: Buffer | null = null;

  constructor(readonly file: FileIdentity, offset: number, private skipFragment = false) {
    this.#offset = offset;
  }

  /** `lost`: the file was replaced or cut. The caller must start again. */
  async poll(limitBytes = MAX_LINE_BYTES, lineLimit = 256): Promise<
    { readonly state: 'lost' } | { readonly state: 'ok'; readonly lines: TranscriptLine[]; readonly mtimeMs: number }
  > {
    const result = await withFile(this.file, async (handle, size, mtimeMs) => {
      if (size < this.#offset) return null;
      const lines: TranscriptLine[] = [];
      const stop = Math.min(size, this.#offset + limitBytes);
      while (this.#offset < stop) {
        const chunk = await readRange(handle, this.#offset, Math.min(stop, this.#offset + READ_WINDOW_BYTES));
        if (chunk.length === 0) return null;
        let cursor = 0;
        for (let index = chunk.indexOf(10); index >= 0; index = chunk.indexOf(10, cursor)) {
          this.#hold(chunk.subarray(cursor, index + 1));
          cursor = index + 1;
          const line = this.#line(this.#offset + cursor);
          if (!this.skipFragment) lines.push(line);
          this.skipFragment = false;
          if (lines.length >= lineLimit) {
            this.#offset += cursor;
            return { state: 'ok' as const, lines, mtimeMs };
          }
        }
        if (cursor < chunk.length) this.#hold(chunk.subarray(cursor));
        this.#offset += chunk.length;
      }
      return { state: 'ok' as const, lines, mtimeMs };
    });
    return result ?? { state: 'lost' };
  }

  #hold(piece: Buffer): void {
    this.#held += piece.length;
    if (this.#head || this.skipFragment) return;
    this.#parts.push(Buffer.from(piece));
    if (this.#held > MAX_LINE_BYTES) {
      this.#head = Buffer.from(Buffer.concat(this.#parts, HEAD_BYTES));
      this.#parts = [];
    }
  }

  #line(end: number): TranscriptLine {
    const bytes = this.#held;
    const line = {
      start: end - bytes, end, bytes, oversized: this.#head !== null,
      text: (this.#head ?? Buffer.concat(this.#parts)).toString('utf8'),
    };
    this.#parts = [];
    this.#held = 0;
    this.#head = null;
    return line;
  }
}
