/**
 * Current screen first, history on demand (pane display, subject 2).
 *
 * A click on a session used to relay its retained bytes (or, since inc5-4, a
 * condensed history pushed through the top rows): every click grew the outer
 * scrollback by the whole history and, without synchronized output, showed
 * it scrolling by. A session is now displayed from its current SCREEN only:
 *
 * - `ScreenShadow` keeps one incremental headless terminal per session, at
 *   the session geometry, fed with every output chunk (the native host owns
 *   one per session). Its `snapshot()` is O(screen): the rows, the cursor,
 *   the alternate screen, the scroll region and the modes, at a sequence
 *   number the live stream resumes from.
 * - `composeScreenPaint()` turns a frame into ONE write framed by DEC 2026
 *   that overwrites every row in place: no erase of the screen, no line feed,
 *   nothing ever scrolls. A row is written then the rest of it erased, so even
 *   a terminal without DEC 2026 never shows a blank row in between.
 * - `HistoryRender` plays the retained bytes into a headless terminal with a
 *   bounded scrollback and serves its lines page by page (the pane viewport,
 *   or an explicit pour into the outer scrollback).
 *
 * Pure TypeScript/Node module with injected `HeadlessCtor` (no `@xterm/headless`
 * dependency inside `@sentropic/cluster-mesh`).
 */
import { TerminalModeTracker } from "./terminal-modes.js";
import { ScreenLines } from "./screen-lines.js";
import { TerminalResetRelay } from "./reset-relay.js";
import { LinkPen, linkLookupOf, type LinkLookup } from "./session-links.js";

/** Lines of history a `HistoryRender` keeps above the screen. */
export const SCREEN_HISTORY_MAX_LINES = 5_000;
/** A history render nobody read for this long is dropped. */
export const SCREEN_HISTORY_IDLE_MS = 60_000;
const SYNC_BEGIN = "\x1b[?2026h";
const SYNC_END = "\x1b[?2026l";
/** Longest unfinished sequence held back for the live stream to complete. */
const INCOMPLETE_TAIL_MAX = 4_096;
/** Slice played into a history render between two yields. */
const PLAY_SLICE = 256 * 1024;
/**
 * Lines a live shadow keeps above its screen: enough for a session displayed
 * taller than it printed (rows come back down from above, as in a terminal)
 * and for the reflow of a width change, never a history.
 */
const SHADOW_MARGIN_LINES = 128;

type Cell = {
  getWidth(): number;
  getChars(): string;
  getFgColor(): number;
  getBgColor(): number;
  isBold(): number;
  isItalic(): number;
  isDim(): number;
  isUnderline(): number;
  isBlink(): number;
  isInverse(): number;
  isInvisible(): number;
  isStrikethrough(): number;
  isOverline(): number;
  isFgRGB(): boolean;
  isBgRGB(): boolean;
  isFgPalette(): boolean;
  isBgPalette(): boolean;
  isBgDefault(): boolean;
  isAttributeDefault(): boolean;
};

type Line = {
  readonly isWrapped: boolean;
  getCell(x: number, cell?: Cell): Cell | undefined;
};

type Buffer = {
  readonly type: "normal" | "alternate";
  readonly cursorX: number;
  readonly cursorY: number;
  readonly baseY: number;
  readonly length: number;
  getLine(y: number): Line | undefined;
  getNullCell(): Cell;
};

export type HeadlessTerminal = {
  readonly cols: number;
  readonly rows: number;
  readonly buffer: { readonly active: Buffer; readonly normal: Buffer; readonly alternate: Buffer };
  readonly modes?: Readonly<{ insertMode?: boolean; originMode?: boolean; wraparoundMode?: boolean }>;
  readonly _core?: {
    readonly _bufferService?: { readonly buffer?: { scrollTop: number; scrollBottom: number } };
    readonly _inputHandler?: { readonly _curAttrData?: unknown };
    readonly coreService?: { readonly decPrivateModes?: { cursorStyle?: string; cursorBlink?: boolean } };
    readonly _charsetService?: { readonly glevel?: number; readonly _charsets?: ReadonlyArray<unknown> };
  };
  write(data: string, callback?: () => void): void;
  resize(cols: number, rows: number): void;
  dispose(): void;
};

export type HeadlessCtor = new (options: {
  cols: number;
  rows: number;
  scrollback: number;
  allowProposedApi: boolean;
}) => HeadlessTerminal;

let headlessCtor: HeadlessCtor | undefined;

/** Register the host's `@xterm/headless` Terminal constructor once at startup. */
export function registerHeadlessTerminalCtor(ctor: HeadlessCtor): void {
  headlessCtor = ctor;
}

/** Resolve the injected headless engine constructor (never imports `@xterm/headless`). */
export function loadHeadlessTerminal(ctor?: HeadlessCtor): Promise<HeadlessCtor> {
  const resolved = ctor ?? headlessCtor;
  if (!resolved) {
    return Promise.reject(new Error("headless-terminal-ctor-not-registered"));
  }
  return Promise.resolve(resolved);
}

/** The engine when already loaded, synchronously. */
export function loadedHeadlessTerminal(): HeadlessCtor | undefined {
  return headlessCtor;
}

/**
 * Split an unfinished escape sequence off the end of `data`: the live stream
 * that follows completes it, so it must reach the terminal unchanged.
 */
export function splitUnfinishedSequence(data: string): { complete: string; tail: string } {
  const from = Math.max(0, data.length - INCOMPLETE_TAIL_MAX);
  const esc = data.lastIndexOf("\x1b");
  if (esc < from) return { complete: data, tail: "" };
  const rest = data.slice(esc);
  const incomplete = (() => {
    if (rest.length === 1) return true;
    const kind = rest[1]!;
    if (kind === "[") {
      for (let i = 2; i < rest.length; i += 1) {
        const c = rest.charCodeAt(i);
        if (c >= 0x40 && c <= 0x7e) return false;
        if (c < 0x20 || c > 0x3f) {
          if (c < 0x20 || c > 0x2f) return false;
        }
      }
      return true;
    }
    if ("]P_^X".includes(kind)) {
      return !rest.includes("\x07") && !rest.includes("\x1b\\");
    }
    if ("()*+".includes(kind)) return rest.length < 3;
    return false;
  })();
  return incomplete ? { complete: data.slice(0, esc), tail: rest } : { complete: data, tail: "" };
}

function colorParams(mode: "fg" | "bg", cell: Cell): string {
  const base = mode === "fg" ? 30 : 40;
  const rgb = mode === "fg" ? cell.isFgRGB() : cell.isBgRGB();
  const palette = mode === "fg" ? cell.isFgPalette() : cell.isBgPalette();
  const color = mode === "fg" ? cell.getFgColor() : cell.getBgColor();
  if (rgb) return `;${base + 8};2;${(color >>> 16) & 255};${(color >>> 8) & 255};${color & 255}`;
  if (palette) {
    if (color < 8) return `;${base + color}`;
    if (color < 16) return `;${base + 60 + color - 8}`;
    return `;${base + 8};5;${color}`;
  }
  return "";
}

/** SGR of a cell (or of the pen of a headless terminal). */
export function sgrOfCell(cell: Cell): string {
  if (cell.isAttributeDefault()) return "\x1b[0m";
  let p = "0";
  if (cell.isBold()) p += ";1";
  if (cell.isDim()) p += ";2";
  if (cell.isItalic()) p += ";3";
  if (cell.isUnderline()) p += ";4";
  if (cell.isBlink()) p += ";5";
  if (cell.isInverse()) p += ";7";
  if (cell.isInvisible()) p += ";8";
  if (cell.isStrikethrough()) p += ";9";
  if (cell.isOverline()) p += ";53";
  p += colorParams("fg", cell);
  p += colorParams("bg", cell);
  return `\x1b[${p}m`;
}

/**
 * One buffer row as text with its colours. The row ends with an erase of the
 * rest of the line (`ESC[K`) when it does not fill the width: painted in
 * place, it replaces whatever the row showed, without a blank in between.
 * With `links`, the OSC 8 hyperlinks of the cells are written back (closed
 * at the end of the row), so the terminal's own hover and Ctrl+click keep
 * working on a repainted row. `full` writes every cell (a row the next one
 * continues: the terminal wraps from its last column, as the session did).
 */
export function serializeRow(
  line: Line | undefined,
  cols: number,
  cell: Cell,
  links?: LinkLookup,
  full = false,
): string {
  if (!line) return "\x1b[K";
  let last = full ? cols - 1 : -1;
  for (let x = cols - 1; x >= 0 && !full; x -= 1) {
    const c = line.getCell(x, cell);
    if (!c || c.getWidth() === 0) continue;
    if (c.getChars() !== "" || !c.isBgDefault() || c.isInverse()) {
      last = x + c.getWidth() - 1;
      break;
    }
  }
  let out = "";
  let current = "\x1b[0m";
  const pen = new LinkPen(links);
  for (let x = 0; x <= last; x += 1) {
    const c = line.getCell(x, cell);
    if (!c || c.getWidth() === 0) continue;
    out += pen.next(c);
    const sgr = sgrOfCell(c);
    if (sgr !== current) {
      out += sgr;
      current = sgr;
    }
    out += c.getChars() || " ";
  }
  out += pen.end();
  if (current !== "\x1b[0m") out += "\x1b[0m";
  // A full row is never followed by an erase: at the last column the cursor
  // waits on the wrap and `ESC[K` would wipe the last character.
  return last + 1 >= cols ? out : `${out}\x1b[K`;
}

/** The plain text of a serialized row (SGR, OSC 8 and the trailing erase removed). */
export function plainRow(row: string): string {
  return row
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\]8;[^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;:]*[mK]/g, "").replace(/\s+$/u, "");
}

export type ScreenCursor = Readonly<{ x: number; y: number }>;

/** The current screen of a session, enough to repaint it in place. */
export type ScreenFrame = Readonly<{
  /** Older hosts cannot attest that the shadow saw every chunk from 1 through seq. */
  coverage?: "complete" | "partial";
  /** Local only. SHA-256 of append-only text through seq, with LF separators. */
  lineDigest?: string;
  /** The next printable character should wrap, even though the visible cursor is clamped. */
  wrapPending?: boolean;
  /** Output sequence the frame includes; the live stream resumes after it. */
  seq: number;
  cols: number;
  rows: number;
  /**
   * Rows of the normal screen continuing the row above them (a soft wrap of
   * the session): painted without cursor positioning, so the terminal keeps
   * the line whole (copy, link detection). Absent: every row is positioned.
   */
  normalWrapped?: readonly boolean[];
  /** Same for the alternate screen. */
  alternateWrapped?: readonly boolean[];
  /** Rows of the normal screen, serialized (`serializeRow`). */
  normal: readonly string[];
  /** Rows of the alternate screen, present only when it is the active one. */
  alternate?: readonly string[];
  /** Cursor of the active screen (0-based). */
  cursor: ScreenCursor;
  /** Cursor of the normal screen while the alternate screen is active. */
  normalCursor?: ScreenCursor;
  /** Scroll region (0-based, inclusive) when it is not the whole screen. */
  scrollRegion?: Readonly<{ top: number; bottom: number }>;
  /** Terminal modes to restore before the alternate screen is entered. */
  modes: string;
  /** Modes to restore after it (alternate keyboard, cursor, keypad). */
  modesAfter: string;
  /** Pen of the application (SGR) at the cursor. */
  pen: string;
  /**
   * State the mode tracker does not follow (wraparound, insert mode, cursor
   * style, line-drawing charset), restored as a raw replay would leave it.
   */
  untracked?: string;
  /** Origin mode (DECOM) of the application: the cursor is region-relative. */
  origin?: boolean;
  /** Unfinished sequence at the end of the stream, relayed unchanged. */
  tail: string;
}>;

/** Active rows of a frame (what the session shows). */
export function activeRows(frame: ScreenFrame): readonly string[] {
  return frame.alternate ?? frame.normal;
}

/**
 * One write that repaints the session area in place: every row overwritten at
 * its position, then the modes, the scroll region and the cursor. No line
 * feed, no erase of the screen or of the scrollback.
 */
export function composeScreenPaint(frame: ScreenFrame): string {
  // Rows are addressed from the top in replace mode and the ASCII charset,
  // whatever the terminal was left in.
  // Autowrap on while rows are painted: a wrapped row continues the one
  // above it (the untracked state restores the application's choice after).
  let out = `${SYNC_BEGIN}\x1b[0m\x1b[4l\x1b[?6l\x1b[?7h\x1b(B\x0f`;
  const position = (wrapped: readonly boolean[] | undefined, y: number): string =>
    y > 0 && wrapped?.[y] === true ? "" : `\x1b[${y + 1};1H`;
  for (let y = 0; y < frame.rows; y += 1) {
    out += `${position(frame.normalWrapped, y)}${frame.normal[y] ?? "\x1b[K"}`;
  }
  let alternateScreen = "";
  if (frame.alternate !== undefined) {
    const nc = frame.normalCursor ?? { x: 0, y: 0 };
    // Normal-screen cursor first: leaving the alternate screen restores it.
    out += `\x1b[${nc.y + 1};${nc.x + 1}H`;
    alternateScreen = "\x1b[?1049h\x1b[H";
    for (let y = 0; y < frame.rows; y += 1) {
      alternateScreen += `${position(frame.alternateWrapped, y)}${frame.alternate[y] ?? "\x1b[K"}`;
    }
  }
  out += frame.modes + alternateScreen + frame.modesAfter;
  if (!frame.wrapPending) out += frame.untracked ?? "";
  if (frame.scrollRegion !== undefined) {
    out += `\x1b[${frame.scrollRegion.top + 1};${frame.scrollRegion.bottom + 1}r`;
  }
  const top = frame.origin === true ? (frame.scrollRegion?.top ?? 0) : 0;
  if (frame.origin === true) out += "\x1b[?6h";
  // CUP clears the pending wrap. Finish with that full row before restoring the pen.
  const x = frame.wrapPending ? 0 : frame.cursor.x;
  out += `\x1b[${frame.cursor.y - top + 1};${x + 1}H`;
  if (frame.wrapPending) out += activeRows(frame)[frame.cursor.y]! + (frame.untracked ?? "");
  out += frame.pen + SYNC_END + frame.tail;
  return out;
}

const MAX_PAINT_BYTES = 512 * 1024;

/** One complete observer paint at K. Undefined keeps the caller on retained replay. */
export function boundedTerminalPaint({ frame, latestSeq }: { frame: ScreenFrame; latestSeq: number }) {
  if (frame?.coverage !== "complete") return undefined;
  const { seq, cols, rows, cursor, normal, alternate, scrollRegion } = frame;
  const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
  const inside = (c?: ScreenCursor) => c && Number.isInteger(c.x) && c.x >= 0 && c.x < cols
    && Number.isInteger(c.y) && c.y >= 0 && c.y < rows;
  if (!positive(seq) || !positive(latestSeq) || seq > latestSeq ||
      !positive(cols) || !positive(rows) || rows > MAX_PAINT_BYTES || !inside(cursor) ||
      (frame.wrapPending && cursor.x !== cols - 1) ||
      (alternate !== undefined && !inside(frame.normalCursor))) return undefined;
  if (scrollRegion !== undefined) {
    const { top, bottom } = scrollRegion;
    if (!Number.isInteger(top) || !Number.isInteger(bottom) || top < 0 || top >= bottom || bottom >= rows ||
        (frame.origin && (cursor.y < top || cursor.y > bottom))) return undefined;
  }

  // Bound the input before composing, then charge the generated VT sequences too.
  let remaining = MAX_PAINT_BYTES;
  const fits = (text: string) => {
    if (typeof text !== "string" || text.length > remaining) return false;
    remaining -= Buffer.byteLength(text);
    return remaining >= 0;
  };
  const fitsRows = (lines: readonly string[], wraps?: readonly boolean[]) => {
    if (!Array.isArray(lines) || lines.length !== rows) return false;
    if (wraps !== undefined && (!Array.isArray(wraps) || wraps.length !== rows || wraps[0])) return false;
    for (let y = 0; y < rows; y++) {
      if (!lines[y] || !fits(lines[y]) || (wraps && typeof wraps[y] !== "boolean")) return false;
    }
    return true;
  };
  if (!fitsRows(normal, frame.normalWrapped) ||
      (alternate !== undefined && !fitsRows(alternate, frame.alternateWrapped)) ||
      ![frame.modes, frame.modesAfter, frame.untracked ?? "", frame.pen, frame.tail].every(fits)) return undefined;
  const data = composeScreenPaint(frame);
  return Buffer.byteLength(data) <= MAX_PAINT_BYTES ? { seq, cols, rows, cursor, data } : undefined;
}

function frameOf(term: HeadlessTerminal, modes: string, seq: number, tail: string): ScreenFrame {
  const cell = term.buffer.normal.getNullCell();
  const normal = term.buffer.normal;
  const rows = term.rows;
  const cols = term.cols;
  const links = linkLookupOf(term);
  // A row the next one continues is written whole; the next one unpositioned.
  const wrappedRows = (buf: Buffer): boolean[] =>
    Array.from({ length: rows }, (_, y) => y > 0 && buf.getLine(buf.baseY + y)?.isWrapped === true);
  const normalWrapped = wrappedRows(normal);
  const normalRows: string[] = [];
  for (let y = 0; y < rows; y += 1) {
    normalRows.push(serializeRow(normal.getLine(normal.baseY + y), cols, cell, links, normalWrapped[y + 1] === true));
  }
  const alternateActive = term.buffer.active.type === "alternate";
  let alternateRows: string[] | undefined;
  let alternateWrapped: boolean[] | undefined;
  if (alternateActive) {
    const alt = term.buffer.alternate;
    alternateWrapped = wrappedRows(alt);
    alternateRows = [];
    for (let y = 0; y < rows; y += 1) {
      alternateRows.push(serializeRow(alt.getLine(alt.baseY + y), cols, cell, links, alternateWrapped[y + 1] === true));
    }
  }
  const active = term.buffer.active;
  const [before, after = ""] = modes.split("\u0000");
  const region = term._core?._bufferService?.buffer;
  const scrollRegion =
    region !== undefined &&
    Number.isSafeInteger(region.scrollTop) &&
    Number.isSafeInteger(region.scrollBottom) &&
    (region.scrollTop !== 0 || region.scrollBottom !== rows - 1)
      ? { top: region.scrollTop, bottom: region.scrollBottom }
      : undefined;
  let untracked = "";
  let origin = false;
  try {
    const m = term.modes;
    if (m?.wraparoundMode === false) untracked += "\x1b[?7l";
    if (m?.insertMode === true) untracked += "\x1b[4h";
    origin = m?.originMode === true;
    const decPrivate = term._core?.coreService?.decPrivateModes;
    const style = decPrivate?.cursorStyle;
    if (style === "block" || style === "underline" || style === "bar") {
      const base = style === "block" ? 1 : style === "underline" ? 3 : 5;
      untracked += `\x1b[${base + (decPrivate?.cursorBlink === true ? 0 : 1)} q`;
    }
    const charsets = term._core?._charsetService;
    const lineDrawing = (g: number): boolean => {
      const map = charsets?._charsets?.[g] as Record<string, string> | undefined;
      return map !== undefined && map["q"] === "─";
    };
    if (lineDrawing(0)) untracked += "\x1b(0";
    if (lineDrawing(1)) untracked += "\x1b)0";
    if (charsets?.glevel === 1) untracked += "\x0e";
  } catch {
    untracked = "";
  }
  let pen = "";
  try {
    const attr = term._core?._inputHandler?._curAttrData as Cell | undefined;
    if (attr && typeof attr.isAttributeDefault === "function" && !attr.isAttributeDefault()) pen = sgrOfCell(attr);
  } catch {
    pen = "";
  }
  return {
    seq,
    cols,
    rows,
    normal: normalRows,
    ...(normalWrapped.some(Boolean) ? { normalWrapped } : {}),
    ...(alternateRows !== undefined ? { alternate: alternateRows } : {}),
    ...(alternateWrapped?.some(Boolean) ? { alternateWrapped } : {}),
    cursor: { x: Math.min(active.cursorX, cols - 1), y: active.cursorY },
    ...(active.cursorX === cols ? { wrapPending: true } : {}),
    ...(alternateActive ? { normalCursor: { x: Math.min(normal.cursorX, cols - 1), y: normal.cursorY } } : {}),
    ...(scrollRegion !== undefined ? { scrollRegion } : {}),
    modes: before ?? "",
    modesAfter: after,
    pen,
    ...(untracked ? { untracked } : {}),
    ...(origin ? { origin } : {}),
    tail,
  };
}

/**
 * The live screen of one session, fed chunk by chunk. Writes, resizes and
 * snapshots are ordered through the engine's own write queue, so a snapshot
 * reads exactly the chunks fed before it, at their geometry.
 */
export class ScreenShadow {
  readonly #term: HeadlessTerminal;
  readonly #modes = new TerminalModeTracker();
  readonly #relay: TerminalResetRelay;
  #tail = "";
  #fedSeq = 0;
  #lines: ScreenLines | undefined = new ScreenLines();
  #complete = true;
  #broken = false;
  #disposed = false;

  constructor(Ctor: HeadlessCtor, cols: number, rows: number) {
    this.#term = new Ctor({
      cols: Math.max(1, Math.trunc(cols)),
      rows: Math.max(1, Math.trunc(rows)),
      scrollback: SHADOW_MARGIN_LINES,
      allowProposedApi: true,
    });
    this.#relay = new TerminalResetRelay(
      (data) => this.#play(data),
      () => this.#modes.resetSequence(),
    );
  }

  /** Last output sequence fed. */
  get seq(): number {
    return this.#fedSeq;
  }

  /** True once the engine refused data: the owner rebuilds the shadow. */
  get broken(): boolean {
    return this.#broken;
  }

  #play(data: string): void {
    const { complete, tail } = splitUnfinishedSequence(this.#tail + data);
    this.#tail = tail;
    if (complete.length === 0) return;
    if (this.#lines && (!this.#complete || !this.#lines.append(complete))) this.#lines = undefined;
    this.#modes.feed(complete);
    try {
      this.#term.write(complete);
    } catch {
      // The engine's write queue overflowed: never fail the host for it.
      this.#broken = true;
    }
  }

  /** Feed the chunk of output `seq` (in order). */
  feed(seq: number, data: string): void {
    if (this.#disposed || this.#broken) return;
    // Host rebuilds end with an empty watermark, even if every chunk was evicted.
    if (seq !== this.#fedSeq + (data.length ? 1 : 0)) this.#complete = false;
    if (data.length > 0) this.#relay.feed(data);
    if (seq > this.#fedSeq) this.#fedSeq = seq;
  }

  /** Feed a retention prefix (modes of evicted output) before older chunks. */
  feedPrefix(prefix: string): void {
    if (this.#disposed || this.#broken || prefix.length === 0) return;
    this.#complete = false;
    this.#relay.feed(prefix);
  }

  /** Resize between the chunks already fed and the next ones. */
  resize(cols: number, rows: number): void {
    if (this.#disposed || this.#broken) return;
    const c = Math.max(1, Math.trunc(cols));
    const r = Math.max(1, Math.trunc(rows));
    // Even a trip back to the original size can have dropped or reflowed rows.
    if (c !== this.#term.cols || r !== this.#term.rows) this.#lines = undefined;
    try {
      this.#term.write("", () => {
        if (!this.#disposed && (this.#term.cols !== c || this.#term.rows !== r)) this.#term.resize(c, r);
      });
    } catch {
      this.#broken = true;
    }
  }

  /** The screen once every chunk fed so far is parsed. */
  snapshot(): Promise<ScreenFrame> {
    if (this.#disposed) return Promise.reject(new Error("screen shadow disposed"));
    if (this.#broken) return Promise.reject(new Error("screen shadow broken"));
    const seq = this.#fedSeq;
    const tail = this.#tail;
    const coverage = this.#complete ? "complete" : "partial";
    const lineDigest = this.#complete && !tail ? this.#lines?.digest() : undefined;
    // The mode tracker advances synchronously, ahead of the engine's write queue.
    const modes = this.#modes.catchUpRestoreSequence("\u0000");
    return new Promise<ScreenFrame>((resolve, reject) => {
      try {
        // The callback runs inside the engine's write loop, right after the
        // chunks queued before it and before any queued after it.
        this.#term.write("", () => {
          try {
            if (this.#broken || this.#disposed) throw new Error("screen shadow broken or disposed");
            resolve({ ...frameOf(this.#term, modes, seq, tail), coverage, ...(lineDigest && { lineDigest }) });
          } catch (error) {
            reject(error);
          }
        });
      } catch (error) {
        this.#broken = true;
        reject(error);
      }
    });
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    try {
      this.#term.dispose();
    } catch {
      /* already gone */
    }
  }
}

/** Retained output as one stream (retention prefix included after a gap). */
export function retainedText(replay: {
  chunks: ReadonlyArray<{ seq: number; data: string }>;
  gap?: unknown;
  terminalModePrefix?: string;
}): string {
  const prefix = replay.gap ? (replay.terminalModePrefix ?? "") : "";
  return prefix + replay.chunks.map((chunk) => chunk.data).join("");
}

/**
 * Frame of a screen rebuilt from raw retained bytes: the compatibility path
 * for a host without `snapshot` (O(retained bytes), done by the client).
 */
export async function frameFromRetained(
  raw: string,
  seq: number,
  cols: number,
  rows: number,
  isAborted?: () => boolean,
  ctor?: HeadlessCtor,
): Promise<ScreenFrame | undefined> {
  const Ctor = await loadHeadlessTerminal(ctor);
  const shadow = new ScreenShadow(Ctor, cols, rows);
  try {
    for (let at = 0; at < raw.length; at += PLAY_SLICE) {
      if (isAborted?.() === true) return undefined;
      shadow.feed(0, raw.slice(at, at + PLAY_SLICE));
      // Let the engine parse this slice before the next abort check.
      await shadow.snapshot().catch(() => undefined);
    }
    if (isAborted?.() === true) return undefined;
    shadow.feed(seq, "");
    const frame = await shadow.snapshot();
    return { ...frame, seq };
  } finally {
    shadow.dispose();
  }
}

export type HistoryPage = Readonly<{
  /** Output sequence the history was rendered at. */
  seq: number;
  /** History lines available above the screen. */
  total: number;
  /** Index of the first line returned (0 = oldest). */
  from: number;
  lines: readonly string[];
}>;

/**
 * The history above the screen, rendered from retained bytes at the session
 * geometry. Pages are read without feeding while a reader pages through one
 * rendering (`atSeq`), so a page never shifts under the reader.
 */
export class HistoryRender {
  readonly #term: HeadlessTerminal;
  readonly #relay: TerminalResetRelay;
  #tail = "";
  #seq = 0;
  lastUsed = 0;

  constructor(Ctor: HeadlessCtor, cols: number, rows: number, maxLines = SCREEN_HISTORY_MAX_LINES) {
    this.#term = new Ctor({
      cols: Math.max(1, Math.trunc(cols)),
      rows: Math.max(1, Math.trunc(rows)),
      scrollback: Math.max(0, Math.trunc(maxLines)),
      allowProposedApi: true,
    });
    const modes = new TerminalModeTracker();
    this.#relay = new TerminalResetRelay(
      (data) => {
        const { complete, tail } = splitUnfinishedSequence(this.#tail + data);
        this.#tail = tail;
        if (complete) this.#term.write(complete);
      },
      () => modes.resetSequence(),
    );
  }

  get seq(): number {
    return this.#seq;
  }

  get cols(): number {
    return this.#term.cols;
  }

  /** Feed retained output up to `seq` (yields between slices). */
  async feed(text: string, seq: number): Promise<void> {
    for (let at = 0; at < text.length; at += PLAY_SLICE) {
      this.#relay.feed(text.slice(at, at + PLAY_SLICE));
      await new Promise<void>((resolve) => this.#term.write("", resolve));
    }
    if (seq > this.#seq) this.#seq = seq;
  }

  /** Lines above the screen of the normal buffer. */
  total(): number {
    return this.#term.buffer.normal.baseY;
  }

  /** Lines `[before - count, before)` of the history (oldest first). */
  page(before: number | undefined, count: number): HistoryPage {
    const normal = this.#term.buffer.normal;
    const total = normal.baseY;
    const end = Math.max(0, Math.min(total, before ?? total));
    const from = Math.max(0, end - Math.max(1, Math.trunc(count)));
    const cell = normal.getNullCell();
    const links = linkLookupOf(this.#term);
    const lines: string[] = [];
    for (let y = from; y < end; y += 1) lines.push(serializeRow(normal.getLine(y), this.#term.cols, cell, links));
    return { seq: this.#seq, total, from, lines };
  }

  dispose(): void {
    try {
      this.#term.dispose();
    } catch {
      /* already gone */
    }
  }
}
