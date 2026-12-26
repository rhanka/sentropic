// A place inside a long text, by its letter: the pixels change when the beginning of the text arrives.
type Carets = Document & {
  caretPositionFromPoint?(x: number, y: number): { readonly offsetNode: Node; readonly offset: number } | null;
  caretRangeFromPoint?(x: number, y: number): Range | null;
};

const wordsOf = (block: HTMLElement) => block.querySelector('.st-chatMessage__text')?.firstChild;

/** The letter that stands at this height of the window, at the start of a line. */
export function letterAt(block: HTMLElement, y: number): number | undefined {
  const words = wordsOf(block);
  if (!words) return undefined;
  const doc = block.ownerDocument as Carets;
  const x = words.parentElement!.getBoundingClientRect().left + 1;
  const spot = doc.caretPositionFromPoint?.(x, y);
  if (spot) return spot.offsetNode === words ? spot.offset : undefined;
  const range = doc.caretRangeFromPoint?.(x, y);
  return range?.startContainer === words ? range.startOffset : undefined;
}

/** The line of this letter, as it is drawn now. */
export function lineOf(block: HTMLElement, letter: number): DOMRect | undefined {
  const words = wordsOf(block);
  const length = words?.textContent?.length ?? 0;
  if (!words || !length) return undefined;
  const at = Math.min(letter, length - 1);
  const range = block.ownerDocument.createRange();
  range.setStart(words, at);
  range.setEnd(words, at + 1);
  return range.getClientRects()[0];
}
