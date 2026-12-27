// The head of a page is read in one window: its first 64 KiB, parsed once by
// parse5, whatever the size of the page. A head that ends in the window gives
// the same tree as the whole page. For a longer head, the end tag and the
// links beyond the window are unknown, and each caller has a defined answer.
import { parse, type DefaultTreeAdapterTypes } from 'parse5';

export const MAX_PREFIX = 64 * 1024;

export function parseHeadPrefix(html: string): DefaultTreeAdapterTypes.Document {
  return parse(html.slice(0, MAX_PREFIX), { sourceCodeLocationInfo: true });
}
