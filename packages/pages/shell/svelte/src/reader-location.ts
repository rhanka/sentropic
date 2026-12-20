const PUBLISHED_ENTRY = '/index.html';

/**
 * Builds the reader iframe source from the gate's origin and the shell fragment.
 *
 * The fragment is the browser-serialized `window.location.hash`, so it is
 * replayed verbatim: never decoded, re-encoded or rebuilt. The shell query
 * string is never forwarded, so the result never carries a query of its own.
 */
export function publishedFrameUrl(targetOrigin: string, shellHash: string): string {
  const entry = targetOrigin + PUBLISHED_ENTRY;
  const carriesFragment = shellHash.length > 1 && shellHash.startsWith('#');
  return carriesFragment ? entry + shellHash : entry;
}
