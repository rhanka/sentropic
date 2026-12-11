import type { DefaultTreeAdapterTypes } from 'parse5';
import { assetMime } from '../core/src/ports/profile.ts';
import type { PageMetadata, ReleaseReaderPort } from './ports.ts';
import { parseHeadPrefix } from './head-prefix.ts';

const imageTypes = new Set(['image/png', 'image/svg+xml', 'image/x-icon', 'image/vnd.microsoft.icon']);
// Bounded reads: the head prefix needs at most the parse cap, an icon is never larger.
const INDEX_PREFIX_BYTES = 1024 * 1024;
const ICON_CAP_BYTES = 256 * 1024;

type IconPage = Pick<PageMetadata, 'id' | 'releaseId'> & Partial<Pick<PageMetadata, 'files'>>;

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

/**
 * Reads at most `cap` bytes of one release file. When the page records the
 * published version, the read is pinned and ranged; `truncate` marks the head
 * prefix, where a partial read is the intended input.
 */
async function readFile(reader: ReleaseReaderPort, page: IconPage, path: string, cap: number,
  truncate: boolean): Promise<Uint8Array | null> {
  const asset = page.files?.find((entry) => entry.path === path);
  const open = reader.openFile;
  if (open && asset?.versionId) {
    if (asset.size === 0) return new Uint8Array(0);
    if (!truncate && asset.size > cap) return null;
    const length = Math.min(cap, asset.size);
    const file = await open.call(reader, page.id, page.releaseId, path,
      { versionId: asset.versionId, range: { start: 0, endInclusive: length - 1 } });
    return file ? collect(file.stream, cap) : null;
  }
  const found = await reader.getFile(page.id, page.releaseId, path);
  return found?.bytes ?? null;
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

export async function publishedIcon(reader: ReleaseReaderPort, page: IconPage, origin: string) {
  const index = await readFile(reader, page, 'index.html', INDEX_PREFIX_BYTES, true);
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
    if (!imageTypes.has(type) || (page.files && !page.files.some((asset) => asset.path === path))) continue;
    const file = await readFile(reader, page, path, ICON_CAP_BYTES, false);
    if (file) return { type, bytes: Buffer.from(file) };
  }
}
