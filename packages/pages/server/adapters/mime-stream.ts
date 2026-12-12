/**
 * M4 wiring — streaming MIME validation for staged content.
 *
 * The streaming equivalent of the artifacts package `validateFileBytes` for
 * bytes that pass through staging: strict UTF-8 for text types, root and
 * forbidden-content scan for SVG, magic-byte prefix for binary types. The
 * wrapper yields the source unchanged while checking it and holds a constant
 * amount of state, never the file.
 *
 * The SVG scan is not a sliding window over recent text. Every forbidden
 * pattern has an unbounded repetition in it (`on[a-z]+`, `\s*=`, `href\s*=`,
 * `xlink:href\s*=`), so any fixed overlap can be stretched past — a window is
 * not equivalent to the whole-buffer validator. Instead each pattern keeps its
 * own progress state, which is what "one character further along" costs, so the
 * stream refuses exactly what `validateFileBytes` refuses and accepts exactly
 * what it accepts.
 */
import { TEXT_MIME_RE, validateFileBytes } from '@sentropic/artifacts/server/mime';

const SVG_HEAD_PREFIX_BYTES = 12;
const WHITESPACE = /\s/;
const MATCH = -1;
/** Automaton states of the two `href` patterns, one per pattern segment. */
const HREF_ASSIGN = 4;
const HREF_QUOTE = 5;
const HREF_LOOKAHEAD = 6;
const XLINK_ASSIGN = 10;
const XLINK_QUOTE = 11;
const XLINK_LOOKAHEAD = 12;

/**
 * Bounded lexical state for the SVG forbidden-content scan. Each field is the
 * number of characters matched so far in its pattern; no text is retained.
 *
 * The patterns are the whole-buffer validator's, character for character:
 * `/<svg[\s>]/i`, `/<script/i`, `/\son[a-z]+\s*=/i`, `href\s*=\s*["'](?!#)/i`
 * and `xlink:href\s*=\s*["'](?!#)/i`. Every automaton below restarts exactly
 * where that pattern could start again, so the stream accepts and refuses the
 * same documents the whole-buffer validator does.
 */
type SvgScan = {
  root: number;
  rootSeen: boolean;
  script: number;
  handler: number;
  href: number;
  xlink: number;
};

const newScan = (): SvgScan => ({ root: 0, rootSeen: false, script: 0, handler: 0, href: 0, xlink: 0 });

const forbidden = (): Error => new Error('SVG contains a script, event handler or external reference');

/** `/<svg[\s>]/` — the root element, recognised across chunk boundaries. */
function stepRoot(state: number, letter: string): number {
  switch (state) {
    case 0: return letter === '<' ? 1 : 0;
    case 1: return letter === 's' ? 2 : letter === '<' ? 1 : 0;
    case 2: return letter === 'v' ? 3 : letter === '<' ? 1 : 0;
    case 3: return letter === 'g' ? 4 : letter === '<' ? 1 : 0;
    default: return WHITESPACE.test(letter) || letter === '>' ? MATCH : letter === '<' ? 1 : 0;
  }
}

/** `<script`. */
function stepScript(state: number, letter: string): number {
  const pattern = '<script';
  if (state < pattern.length && letter === pattern[state]) {
    return state + 1 === pattern.length ? MATCH : state + 1;
  }
  return letter === '<' ? 1 : 0;
}

/**
 * `\son[a-z]+\s*=` — whitespace, `on`, one or more letters, optional
 * whitespace, `=`. The letter run (state 4) and the whitespace run (state 5)
 * are distinct states: a letter after that whitespace cannot continue the
 * pattern (`[a-z]+\s*=` admits no letter there), so `\son a b=` is not a match.
 */
function stepHandler(state: number, letter: string): number {
  const space = WHITESPACE.test(letter);
  const word = letter >= 'a' && letter <= 'z';
  switch (state) {
    case 0: return space ? 1 : 0;
    case 1: return letter === 'o' ? 2 : space ? 1 : 0;
    case 2: return letter === 'n' ? 3 : space ? 1 : 0;
    case 3: return word ? 4 : space ? 1 : 0;
    case 4: return letter === '=' ? MATCH : word ? 4 : space ? 5 : 0;
    default: return letter === '=' ? MATCH : space ? 5 : letter === 'o' ? 2 : 0;
  }
}

/** `href\s*=\s*["'](?!#)` — the quote matches unless `#` follows it. */
function stepHref(state: number, letter: string): number {
  const space = WHITESPACE.test(letter);
  switch (state) {
    case 0: return letter === 'h' ? 1 : 0;
    case 1: return letter === 'r' ? 2 : letter === 'h' ? 1 : 0;
    case 2: return letter === 'e' ? 3 : letter === 'h' ? 1 : 0;
    case 3: return letter === 'f' ? HREF_ASSIGN : letter === 'h' ? 1 : 0;
    case HREF_ASSIGN: return letter === '=' ? HREF_QUOTE : space ? HREF_ASSIGN : letter === 'h' ? 1 : 0;
    case HREF_QUOTE: return letter === '"' || letter === "'" ? HREF_LOOKAHEAD : space ? HREF_QUOTE : letter === 'h' ? 1 : 0;
    default: return letter === '#' ? 0 : MATCH;
  }
}

/** `xlink:href\s*=\s*["'](?!#)`. */
function stepXlink(state: number, letter: string): number {
  const space = WHITESPACE.test(letter);
  const restart = (): number => (letter === 'x' ? 1 : 0);
  switch (state) {
    case 0: return letter === 'x' ? 1 : 0;
    case 1: return letter === 'l' ? 2 : restart();
    case 2: return letter === 'i' ? 3 : restart();
    case 3: return letter === 'n' ? 4 : restart();
    case 4: return letter === 'k' ? 5 : restart();
    case 5: return letter === ':' ? 6 : restart();
    case 6: return letter === 'h' ? 7 : restart();
    case 7: return letter === 'r' ? 8 : letter === 'h' ? 7 : restart();
    case 8: return letter === 'e' ? 9 : letter === 'h' ? 7 : restart();
    case 9: return letter === 'f' ? XLINK_ASSIGN : letter === 'h' ? 7 : restart();
    case XLINK_ASSIGN: return letter === '=' ? XLINK_QUOTE : space ? XLINK_ASSIGN : letter === 'h' ? 7 : restart();
    case XLINK_QUOTE: return letter === '"' || letter === "'" ? XLINK_LOOKAHEAD
      : space ? XLINK_QUOTE : letter === 'h' ? 7 : restart();
    default: return letter === '#' ? 0 : MATCH;
  }
}

/**
 * Scans one decoded character and throws when it completes a forbidden
 * pattern. State is constant size; the character is never accumulated.
 */
function scanSvg(state: SvgScan, letter: string): void {
  // `/i` on the whole-buffer patterns: every automaton sees the folded form.
  const lower = letter.toLowerCase();
  if (!state.rootSeen) {
    state.root = stepRoot(state.root, lower);
    if (state.root === MATCH) { state.rootSeen = true; state.root = 0; }
  }
  state.script = stepScript(state.script, lower);
  if (state.script === MATCH) throw forbidden();
  state.handler = stepHandler(state.handler, lower);
  if (state.handler === MATCH) throw forbidden();
  state.href = stepHref(state.href, lower);
  if (state.href === MATCH) throw forbidden();
  state.xlink = stepXlink(state.xlink, lower);
  if (state.xlink === MATCH) throw forbidden();
}

/**
 * The pending negative lookahead at end of input. `(?!#)` succeeds when no
 * `#` follows, and nothing follows the last character, so a quote that ends
 * the document completes the pattern. The whole-buffer validator matches it;
 * a stream that only checks on the next character would accept it.
 */
function finishSvg(state: SvgScan): void {
  if (state.href === HREF_LOOKAHEAD || state.xlink === XLINK_LOOKAHEAD) throw forbidden();
}

/** Tee-validation wrapper over one byte source, decided by declared MIME. */
export async function* validatedChunks(
  mime: string, source: AsyncIterable<Uint8Array>,
): AsyncIterable<Uint8Array> {
  if (!TEXT_MIME_RE.test(mime)) {
    // Binary types: the longest signature checked anywhere is the 12-byte
    // webp/mp4/avif prefix, so a 12-byte head carries every magic rule.
    const head = new Uint8Array(SVG_HEAD_PREFIX_BYTES);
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
  const scan = newScan();
  try {
    for await (const chunk of source) {
      const text = decoder.decode(chunk, { stream: true });
      if (svg) for (const letter of text) scanSvg(scan, letter);
      yield chunk;
    }
    const tail = decoder.decode();
    if (svg) for (const letter of tail) scanSvg(scan, letter);
  } catch (failure) {
    if (failure instanceof Error && /^SVG contains/.test(failure.message)) throw failure;
    throw new Error(`text type ${mime} is not strict UTF-8`);
  }
  if (svg) finishSvg(scan);
  if (svg && !scan.rootSeen) throw new Error('SVG has no root <svg> element');
}
