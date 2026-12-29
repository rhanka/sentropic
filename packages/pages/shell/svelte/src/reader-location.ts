const PUBLISHED_ENTRY = '/index.html';

/**
 * Builds the reader iframe source from the gate's origin and the shell fragment.
 *
 * The fragment is the browser-serialized `window.location.hash`, so it is
 * replayed verbatim: never decoded, re-encoded or rebuilt. The standalone
 * marker lets the page script leave shortcuts alone in that view.
 */
export function publishedFrameUrl(targetOrigin: string, shellHash: string, standalone = false): string {
  const entry = targetOrigin + PUBLISHED_ENTRY + (standalone ? '?view=page' : '');
  const carriesFragment = shellHash.length > 1 && shellHash.startsWith('#');
  return carriesFragment ? entry + shellHash : entry;
}
