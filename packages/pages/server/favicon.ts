import type { DefaultTreeAdapterTypes } from 'parse5';
import { assetMime } from '../core/src/ports/profile.ts';
import type { PageMetadata, ReleaseReaderPort } from './ports.ts';
import { parseHeadPrefix } from './head-prefix.ts';

const imageTypes = new Set(['image/png', 'image/svg+xml', 'image/x-icon', 'image/vnd.microsoft.icon']);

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

export async function publishedIcon(reader: ReleaseReaderPort, page: Pick<PageMetadata, 'id' | 'releaseId'> &
  Partial<Pick<PageMetadata, 'files'>>, origin: string) {
  const index = await reader.getFile(page.id, page.releaseId, 'index.html');
  if (!index) return;
  for (const href of iconLinks(new TextDecoder().decode(index.bytes))) {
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
    const file = await reader.getFile(page.id, page.releaseId, path);
    if (file) return { type, bytes: Buffer.from(file.bytes) };
  }
}
