// A place inside a long text, by its letter: the pixels change when the beginning of the text arrives.
type Carets = Document & {
  caretPositionFromPoint?(x: number, y: number): { readonly offsetNode: Node; readonly offset: number } | null;
  caretRangeFromPoint?(x: number, y: number): Range | null;
};

const wordsOf = (block: HTMLElement) => block.querySelector('.st-chatMessage__text')?.firstChild;

type SourceRun = { readonly words: Node; readonly start: number; readonly length: number; readonly sourceLength?: number };

function* sourceRuns(markdown: HTMLElement): Iterable<SourceRun> {
  for (const element of markdown.querySelectorAll<HTMLElement>('[data-source-offset]')) {
    const words = element.firstChild;
    if (!words?.textContent?.length || words.nodeType !== words.TEXT_NODE) continue;
    const sourceLength = element.dataset.sourceLength;
    yield { words, start: Number(element.dataset.sourceOffset), length: words.textContent.length,
      sourceLength: sourceLength === undefined ? undefined : Number(sourceLength) };
  }
}

function letterRect(range: Range, words: Node, at: number): DOMRect | undefined {
  range.setStart(words, at);
  range.setEnd(words, at + 1);
  return range.getClientRects()[0];
}

/** The letter that stands at this height of the window, at the start of a line. */
export function letterAt(block: HTMLElement, y: number): number | undefined {
  const markdown = block.querySelector<HTMLElement>('[data-markdown]');
  if (markdown) {
    const range = block.ownerDocument.createRange();
    for (const { words, start, length, sourceLength } of sourceRuns(markdown)) {
      range.selectNodeContents(words);
      if (range.getBoundingClientRect().bottom <= y) continue;
      // Markdown has no single text node at the left edge. Find the first glyph on this line.
      let low = 0;
      let high = length;
      while (low < high) {
        const at = (low + high) >>> 1;
        if ((letterRect(range, words, at)?.bottom ?? 0) <= y) low = at + 1;
        else high = at;
      }
      if (low < length) return start + (sourceLength === undefined ? low : 0);
    }
    return undefined;
  }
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
  const markdown = block.querySelector<HTMLElement>('[data-markdown]');
  if (markdown) {
    const range = block.ownerDocument.createRange();
    let last: SourceRun | undefined;
    for (const run of sourceRuns(markdown)) {
      if (letter < run.start + (run.sourceLength ?? run.length)) {
        return letterRect(range, run.words, run.sourceLength === undefined ? Math.max(0, letter - run.start) : 0);
      }
      last = run;
    }
    return last && letterRect(range, last.words, last.length - 1);
  }
  const words = wordsOf(block);
  const length = words?.textContent?.length ?? 0;
  if (!words || !length) return undefined;
  return letterRect(block.ownerDocument.createRange(), words, Math.min(letter, length - 1));
}
