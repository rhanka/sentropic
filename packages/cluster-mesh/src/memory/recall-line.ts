// Recall, the lines of the block: one line per item whatever its text holds,
// measured in bytes, cut on a character and marked when it is cut.

export type Shown = { readonly text: string; readonly masked: number } | { readonly withheld: 'unauthorised' | 'unscreened' };
/** One line before its text is measured: who and when, then what may be shown. */
export interface Line {
  readonly prefix: string; readonly shown: Shown;
  /** The size and reference of a journal turn; a Track or lane line already carries its id. */
  readonly source?: { readonly size: number; readonly ref: string; readonly truncated: boolean };
  /** A final answer ends with the next action: a cut keeps both ends. */
  readonly bothEnds?: boolean;
}
const MIN_CUT = 40;
export const bytes = (text: string): number => Buffer.byteLength(text, 'utf8');
/** One line whatever the text holds: JSON escapes, plus what a terminal or a model could read as a break or a direction. */
const quote = (text: string): string => JSON.stringify(text)
  .replace(/[\u007f-\u009f\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
export const token = (value: string): string => (/^[\w.:@-]{1,64}$/.test(value) ? value : quote(value.slice(0, 64)));
const QUOTES = 2;

/** The longest start (or end) of a text whose quoted form fits. */
const fitting = (text: string, limit: number, fromEnd = false): string => {
  const window = [...(fromEnd ? text.slice(-limit) : text.slice(0, limit))];
  if (fromEnd) window.reverse();
  const kept: string[] = [];
  let used = QUOTES;
  for (const char of window) {
    used += bytes(quote(char)) - QUOTES;
    if (used > limit) break;
    kept.push(char);
  }
  return (fromEnd ? kept.reverse() : kept).join('');
};

export const plain = (value: string): string => (/^[\w ,.:-]{1,64}$/.test(value) ? value : 'unknown');

/** A turn on one line of at most `limit` bytes, cut and marked if needed; undefined when too little would remain. */
export const turnLine = ({ prefix, shown, source, bothEnds }: Line, limit: number): string | undefined => {
  const ref = source === undefined ? '' : `, ref ${token(source.ref)}`;
  if ('withheld' in shown) {
    const line = `${prefix}: [text withheld, ${source?.size ?? 0} bytes${ref}]`;
    return bytes(line) <= limit ? line : undefined;
  }
  const whole = `${prefix}: ${quote(shown.text)}`;
  if (source?.truncated !== true && bytes(whole) <= limit) return whole;
  const mark = source?.truncated === true ? ` [cut, recorded in part${ref}]` : ` [cut, ${source?.size ?? bytes(shown.text)} bytes in full${ref}]`;
  const gap = ' [...] ';
  const room = limit - bytes(`${prefix}: ${mark}${bothEnds === true ? gap : ''}`);
  if (room < MIN_CUT) return undefined;
  if (bothEnds !== true) return `${prefix}: ${quote(fitting(shown.text, room))}${mark}`;
  const head = Math.floor(room * 0.4);
  return `${prefix}: ${quote(fitting(shown.text, head))}${gap}${quote(fitting(shown.text, room - head, true))}${mark}`;
};

/** A titled line: the id and the state stay whole, the title gives way. */
export const titleLine = ({ prefix, shown }: Line, limit: number): string => {
  if ('withheld' in shown) return `${prefix}: [text withheld]`;
  const kept = fitting(shown.text, limit);
  return `${prefix}: ${quote(kept)}${kept === shown.text ? '' : '...'}`;
};
