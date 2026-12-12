import type { DefaultTreeAdapterTypes } from 'parse5';
import { assetMime } from '../core/src/ports/profile.ts';
import type { PageMetadata, PinnedReleaseReaderPort } from './ports.ts';
import { parseHeadPrefix } from './head-prefix.ts';

const imageTypes = new Set(['image/png', 'image/svg+xml', 'image/x-icon', 'image/vnd.microsoft.icon']);
// Bounded reads: the head prefix needs at most the parse cap, an icon is never larger.
const INDEX_PREFIX_BYTES = 1024 * 1024;
const ICON_CAP_BYTES = 256 * 1024;

type IconPage = Pick<PageMetadata, 'id' | 'releaseId'> & Partial<Pick<PageMetadata, 'files'>>;

/** At most `cap` bytes of one published file; `null` when the release publishes none. */
export type IconFileReader = (path: string, read: { cap: number; truncate: boolean }) => Promise<Uint8Array | null>;

const collect = async (stream: AsyncIterable<Uint8Array>, cap: number): Promise<Buffer> => {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const room = cap - total;
    if (room <= 0) break;
    const slice = chunk.byteLength > room ? chunk.subarray(0, room) : chunk;
    chunks.push(slice);
    total += slice.byteLength;
  }
  return Buffer.concat(chunks);
};

/** At most `cap` bytes of a published stream: one icon never pulls a whole object. */
export const collectIconBytes = collect;

/**
 * Site reader over one release. A file is only read through the version the
 * page published and only within the requested cap: an unpinned file has no
 * bytes here, because the latest object behind the key is never a substitute.
 */
export function pinnedIconReader(reader: PinnedReleaseReaderPort, page: IconPage): IconFileReader {
  return async (path, { cap, truncate }) => {
    const asset = page.files?.find((entry) => entry.path === path);
    if (!asset?.versionId) return null;
    if (asset.size === 0) return new Uint8Array(0);
    if (!truncate && asset.size > cap) return null;
    const length = Math.min(cap, asset.size);
    const file = await reader.openFile(page.id, page.releaseId, path,
      { versionId: asset.versionId, range: { start: 0, endInclusive: length - 1 } });
    return file ? collect(file.stream, cap) : null;
  };
}

function iconLinks(html: string): string[] {
  const links: string[] = [];
  const pending: DefaultTreeAdapterTypes.Node[] = [parseHeadPrefix(html)];
  while (pending.length) {
    const node = pending.pop()!;
    // Head-only discovery on the proven prefix: body-declared icons are out.
    if ('tagName' in node && node.tagName === 'body') continue;
    if ('tagName' in node && node.tagName === 'link' && node.namespaceURI === 'http://www.w3.org/1999/xhtml') {
      const rel = node.attrs.find(({ name }) => name === 'rel')?.value;
      const href = node.attrs.find(({ name }) => name === 'href')?.value.trim();
      if (href && rel?.toLowerCase().split(/[\t\n\f\r ]+/).includes('icon')) links.push(href);
    }
    if ('childNodes' in node) {
      for (let i = node.childNodes.length - 1; i >= 0; i--) pending.push(node.childNodes[i]);
    }
  }
  return links.reverse();
}

export async function publishedIcon(open: IconFileReader, origin: string) {
  const index = await open('index.html', { cap: INDEX_PREFIX_BYTES, truncate: true });
  if (!index) return;
  for (const href of iconLinks(new TextDecoder().decode(index))) {
    if (/^data:/i.test(href)) {
      const data = /^data:([^;,]+)(?:;charset=[^;,]+)?(;base64)?,([\s\S]*)$/i.exec(href);
      const type = data?.[1].toLowerCase();
      if (!data || !type || !imageTypes.has(type)) continue;
      try {
        const bytes = Buffer.from(decodeURIComponent(data[3]), data[2] ? 'base64' : 'utf8');
        if (bytes.length) return { type, bytes };
      } catch {
        continue;
      }
    }

    let path: string;
    try {
      const url = new URL(href, origin + '/index.html');
      if (url.origin !== origin) continue;
      const segments = url.pathname.slice(1).split('/').map(decodeURIComponent);
      if (segments.some((segment) => segment.includes('/'))) continue;
      path = segments.join('/');
    } catch {
      continue;
    }
    const type = assetMime(path);
    if (!imageTypes.has(type)) continue;
    const file = await open(path, { cap: ICON_CAP_BYTES, truncate: false });
    if (file) return { type, bytes: Buffer.from(file) };
  }
}
