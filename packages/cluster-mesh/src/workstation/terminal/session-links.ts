/**
 * Links in the displayed session (pane link fix).
 *
 * The station owns the outer mouse for the whole attach, and the right panel
 * breaks the outer terminal's soft wraps (a session line that wraps reaches
 * the outer terminal as two rows ending at the panel separator). Links are
 * therefore read from the headless mirror of the session screen:
 *
 * - an OSC 8 hyperlink is the `urlId` of a cell, resolved by the engine's
 *   link service (`@xterm/headless` parses OSC 8 like xterm.js);
 * - a plain URL (`http`, `https`, `file`) is found on the logical line, the
 *   soft-wrapped rows joined, so a URL cut by the session width stays whole.
 *
 * The same helpers write OSC 8 back when the pane repaints cells from a
 * headless screen (screen-first display, catch-up, selection highlight), so
 * the terminal's own hover and Ctrl+click keep working on repainted rows.
 *
 * Nothing here writes to a terminal or opens anything.
 */

/** A hyperlink as the engine stores it (OSC 8 `id` parameter and URI). */
export type CellLink = Readonly<{ id?: string; uri: string }>;

/** Resolves the `urlId` of a cell to its hyperlink. */
export type LinkLookup = (urlId: number) => CellLink | undefined;

interface LinkCell {
  getChars(): string;
  getWidth(): number;
  hasExtendedAttrs?(): number | boolean;
  readonly extended?: { readonly urlId?: number };
}

interface LinkLine {
  readonly isWrapped: boolean;
  getCell(x: number, cell?: never): LinkCell | undefined;
}

interface LinkBuffer {
  getLine(y: number): LinkLine | undefined;
}

/** Longest logical line walked for a plain URL (rows). */
const MAX_LOGICAL_ROWS = 64;
/** Longest URI written back as OSC 8 or handed to the opener. */
export const MAX_LINK_LENGTH = 8_192;
const OSC8_ID = /^[A-Za-z0-9._+-]{1,64}$/;
const ALLOWED_PROTOCOLS = new Set(["http:", "https:", "file:"]);

/** OSC 8 that ends a hyperlink (ST terminated, as most emitters write it). */
export const OSC8_CLOSE = "\x1b]8;;\x1b\\";

/**
 * Link service of a headless terminal, or `undefined` when the engine does
 * not expose one (the caller then simply finds no OSC 8 link).
 */
export function linkLookupOf(term: unknown): LinkLookup | undefined {
  const service = (term as { _core?: { _oscLinkService?: { getLinkData?(id: number): unknown } } } | undefined)
    ?._core?._oscLinkService;
  if (!service || typeof service.getLinkData !== "function") return undefined;
  return (urlId: number) => {
    if (!Number.isSafeInteger(urlId) || urlId <= 0) return undefined;
    try {
      const data = service.getLinkData!(urlId) as { id?: unknown; uri?: unknown } | undefined;
      if (!data || typeof data.uri !== "string" || data.uri.length === 0) return undefined;
      return typeof data.id === "string" && OSC8_ID.test(data.id) ? { id: data.id, uri: data.uri } : { uri: data.uri };
    } catch {
      return undefined;
    }
  };
}

/**
 * `urlId` of a cell (0: none). The engine reuses a cell object between reads
 * and leaves its extended attributes in place for a cell without any, so the
 * flag is checked first.
 */
export function cellUrlId(cell: LinkCell | undefined): number {
  if (!cell) return 0;
  if (typeof cell.hasExtendedAttrs === "function" && !cell.hasExtendedAttrs()) return 0;
  const id = cell.extended?.urlId;
  return typeof id === "number" && id > 0 ? id : 0;
}

/** Normalize an allowed URL for the terminal or the workstation opener. */
export function validateLinkTarget(raw: string): string | undefined {
  // eslint-disable-next-line no-control-regex
  if (raw.length === 0 || raw.length > MAX_LINK_LENGTH || /[\x00-\x20\x7f-\x9f]/.test(raw)) return undefined;
  try {
    const url = new URL(raw);
    if (!ALLOWED_PROTOCOLS.has(url.protocol) || url.username !== "" || url.password !== "") return undefined;
    if (url.protocol === "file:") {
      if (url.hostname !== "" && url.hostname !== "localhost") return undefined;
      // eslint-disable-next-line no-control-regex
      if (/[\x00-\x1f\x7f-\x9f]/.test(decodeURIComponent(url.pathname))) return undefined;
    } else if (url.hostname === "") {
      return undefined;
    }
    return url.href.length <= MAX_LINK_LENGTH ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/**
 * OSC 8 that opens `link` (empty string when it cannot be written safely).
 * `fallbackId` groups the cells of one link across rows when the session gave
 * no `id` of its own.
 */
export function osc8Open(link: CellLink, fallbackId?: string): string {
  const uri = validateLinkTarget(link.uri);
  if (uri === undefined) return "";
  const id = link.id !== undefined && OSC8_ID.test(link.id) ? link.id : fallbackId;
  return `\x1b]8;${id !== undefined && OSC8_ID.test(id) ? `id=${id}` : ""};${uri}\x1b\\`;
}

/**
 * Tracks the hyperlink of consecutive cells while a row is serialized:
 * `next(cell)` returns the OSC 8 to write before the cell, `end()` the one
 * that closes a link still open at the end of the row.
 */
export class LinkPen {
  readonly #lookup: LinkLookup | undefined;
  #urlId = 0;
  #open = false;

  constructor(lookup: LinkLookup | undefined) {
    this.#lookup = lookup;
  }

  next(cell: LinkCell | undefined): string {
    if (!this.#lookup) return "";
    const urlId = cellUrlId(cell);
    if (urlId === this.#urlId) return "";
    let out = this.#open ? OSC8_CLOSE : "";
    this.#open = false;
    this.#urlId = urlId;
    if (urlId > 0) {
      const link = this.#lookup(urlId);
      const open = link ? osc8Open(link, `h2a-${urlId}`) : "";
      if (open) {
        out += open;
        this.#open = true;
      }
    }
    return out;
  }

  end(): string {
    const out = this.#open ? OSC8_CLOSE : "";
    this.#open = false;
    this.#urlId = 0;
    return out;
  }
}

/**
 * OSC 8 `id` of a plain URL the pane links itself: the same for every row
 * of the URL, so the terminal highlights them together.
 */
export function plainLinkId(url: string): string {
  let h = 5381;
  for (let i = 0; i < url.length; i += 1) h = ((h * 33) ^ url.charCodeAt(i)) >>> 0;
  return `h2a-u${h.toString(36)}`;
}

/** A plain URL found in a text, `[start, end)` in UTF-16 code units. */
export type UrlMatch = Readonly<{ start: number; end: number; url: string }>;

// Scheme, then anything but blanks, quotes, angle brackets, controls and
// box-drawing glyphs (TUI frames drawn right after a URL).
// eslint-disable-next-line no-control-regex
const URL_RE = /\b(?:https?|file):\/\/[^\s<>"'`\x00-\x1f\x7f-\x9f─-▟]+/giu;
const TRAILING_PUNCT = /[.,;:!?…]$/u;
const PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["(", ")"],
  ["[", "]"],
  ["{", "}"],
];

function count(text: string, ch: string): number {
  let n = 0;
  for (const c of text) if (c === ch) n += 1;
  return n;
}

/** Trailing punctuation and unbalanced closing brackets are prose, not URL. */
function trimUrl(raw: string): string {
  let url = raw;
  for (;;) {
    if (TRAILING_PUNCT.test(url)) {
      url = url.slice(0, -1);
      continue;
    }
    const pair = PAIRS.find(([, close]) => url.endsWith(close));
    if (pair && count(url, pair[1]) > count(url, pair[0])) {
      url = url.slice(0, -1);
      continue;
    }
    return url;
  }
}

/** Plain `http`, `https` and `file` URLs of `text`. */
export function findUrls(text: string): UrlMatch[] {
  const out: UrlMatch[] = [];
  URL_RE.lastIndex = 0;
  for (let m = URL_RE.exec(text); m !== null; m = URL_RE.exec(text)) {
    const url = trimUrl(m[0]);
    // A bare scheme ("https://") is not a link.
    if (/^[a-z]+:\/\/$/iu.test(url)) continue;
    out.push({ start: m.index, end: m.index + url.length, url });
  }
  return out;
}

/** Text of a logical line with, for each cell, its offset in the text. */
type LogicalLine = Readonly<{
  text: string;
  /** First buffer row of the line. */
  top: number;
  /** `offsets[r][x]`: text offset of cell `x` of row `top + r` (-1: none). */
  offsets: readonly (readonly number[])[];
}>;

function logicalLine(buf: LinkBuffer, y: number, cols: number): LogicalLine | undefined {
  if (!buf.getLine(y)) return undefined;
  let top = y;
  while (buf.getLine(top)?.isWrapped === true) {
    if (top === 0 || y - top === MAX_LOGICAL_ROWS - 1) return undefined;
    top -= 1;
  }
  let bottom = y;
  while (buf.getLine(bottom + 1)?.isWrapped === true) {
    if (bottom - top === MAX_LOGICAL_ROWS - 1) return undefined;
    bottom += 1;
  }
  let text = "";
  const offsets: number[][] = [];
  for (let r = top; r <= bottom; r += 1) {
    const line = buf.getLine(r);
    const row: number[] = new Array<number>(cols).fill(-1);
    offsets.push(row);
    for (let x = 0; x < cols; x += 1) {
      const cell = line?.getCell(x);
      const width = cell?.getWidth() ?? 1;
      if (width === 0) {
        // Right half of a wide glyph: same text as its left half.
        row[x] = x > 0 ? (row[x - 1] ?? -1) : -1;
        continue;
      }
      row[x] = text.length;
      const chars = cell?.getChars() ?? "";
      text += chars.length > 0 ? chars : " ";
    }
  }
  return { text, top, offsets };
}

/** Plain URL under cell `(y, x)` of the buffer (`y` absolute), or `undefined`. */
export function plainUrlAt(buf: LinkBuffer, y: number, x: number, cols: number): string | undefined {
  const line = logicalLine(buf, y, cols);
  if (!line) return undefined;
  const at = line.offsets[y - line.top]?.[x] ?? -1;
  if (at < 0) return undefined;
  const hit = findUrls(line.text).find((m) => at >= m.start && at < m.end);
  return hit?.url;
}

/**
 * Link under cell `(y, x)`: the OSC 8 hyperlink of the cell first (what the
 * session meant, whatever the text shows), else a plain URL of the logical
 * line. Raw: the opener validates it.
 */
export function linkAt(
  buf: LinkBuffer,
  y: number,
  x: number,
  cols: number,
  lookup: LinkLookup | undefined,
): string | undefined {
  if (x < 0 || x >= cols) return undefined;
  const urlId = cellUrlId(buf.getLine(y)?.getCell(x));
  if (urlId > 0) {
    const link = lookup?.(urlId);
    if (link) return link.uri;
  }
  return plainUrlAt(buf, y, x, cols);
}

/** Cells of a plain URL on one row: `[from, to]` inclusive, 0-based columns. */
export type RowLinkSpan = Readonly<{ row: number; from: number; to: number; url: string }>;

/**
 * Plain URLs that a soft wrap cut across rows `[firstRow, lastRow]` (absolute),
 * as per-row cell spans. A URL on one row is left alone: the terminal finds
 * it itself. Cells that already carry an OSC 8 link are skipped.
 */
export function wrappedUrlSpans(
  buf: LinkBuffer,
  firstRow: number,
  lastRow: number,
  cols: number,
): RowLinkSpan[] {
  const spans: RowLinkSpan[] = [];
  let y = firstRow;
  while (y <= lastRow) {
    const line = logicalLine(buf, y, cols);
    if (!line) {
      // The remainder of an incomplete logical line cannot yield URL spans.
      do y += 1;
      while (y <= lastRow && buf.getLine(y)?.isWrapped === true);
      continue;
    }
    const rows = line.offsets.length;
    if (rows > 1) {
      for (const m of findUrls(line.text)) {
        const pieces: RowLinkSpan[] = [];
        for (let r = 0; r < rows; r += 1) {
          const offsets = line.offsets[r]!;
          let from = -1;
          let to = -1;
          for (let x = 0; x < cols; x += 1) {
            const at = offsets[x]!;
            if (at >= m.start && at < m.end) {
              if (from < 0) from = x;
              to = x;
            }
          }
          if (from >= 0) pieces.push({ row: line.top + r, from, to, url: m.url });
        }
        if (pieces.length < 2) continue;
        const linked = pieces.some((p) => {
          const row = buf.getLine(p.row);
          for (let x = p.from; x <= p.to; x += 1) if (cellUrlId(row?.getCell(x)) > 0) return true;
          return false;
        });
        if (linked) continue;
        for (const p of pieces) if (p.row >= firstRow && p.row <= lastRow) spans.push(p);
      }
    }
    y = line.top + rows;
  }
  return spans;
}
