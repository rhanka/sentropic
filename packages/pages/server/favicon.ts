import type { DefaultTreeAdapterTypes } from 'parse5';
import { assetMime } from '../core/src/ports/profile.ts';
import type { PageMetadata, ReleaseReaderPort } from './ports.ts';
import { MAX_PREFIX, parseHeadPrefix } from './head-prefix.ts';

/** An icon file longer than this is not an icon: the default one is shown. */
export const maxIconBytes = 1024 * 1024;

export type PublishedIcon = { type: string; bytes: Buffer<ArrayBuffer> };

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

export interface IconCache {
  resolve(key: string, load: () => Promise<PublishedIcon | undefined>): Promise<PublishedIcon | undefined>;
}

/**
 * Per-release icon cache, strictly bounded in entries and bytes, with
 * single-flight loads. Callers run their access checks before `resolve`:
 * a hit is only ever served to a caller already authorised for the page.
 * Failures propagate and "no icon" is never retained, so a transient store
 * error cannot become a permanently icon-less page.
 */
export function createIconCache(maxEntries = 128, maxBytes = 8 * 1024 * 1024): IconCache {
  const settled = new Map<string, PublishedIcon>();
  const inflight = new Map<string, Promise<PublishedIcon | undefined>>();
  let settledBytes = 0;
  return {
    resolve(key, load) {
      const hit = settled.get(key);
      if (hit) {
        settled.delete(key);
        settled.set(key, hit);
        return Promise.resolve(hit);
      }
      const pending = inflight.get(key);
      if (pending) return pending;
      const promise = (async () => {
        try {
          const icon = await load();
          if (icon && icon.bytes.length <= maxBytes) {
            while (settled.size >= maxEntries || settledBytes + icon.bytes.length > maxBytes) {
              const oldest = settled.entries().next().value;
              if (!oldest) break;
              settled.delete(oldest[0]);
              settledBytes -= oldest[1].bytes.length;
            }
            settled.set(key, icon);
            settledBytes += icon.bytes.length;
          }
          return icon;
        } finally {
          inflight.delete(key);
        }
      })();
      inflight.set(key, promise);
      return promise;
    },
  };
}

// True when the closing quote of this href value is inside the prefix.
function hrefClosed(html: string, href: string): boolean {
  const at = html.lastIndexOf(href);
  const next = at === -1 ? undefined : html[at + href.length];
  return next === '"' || next === "'";
}

export async function publishedIcon(reader: ReleaseReaderPort, page: Pick<PageMetadata, 'id' | 'releaseId'> &
  Partial<Pick<PageMetadata, 'files'>>, origin: string): Promise<PublishedIcon | undefined> {
  // An icon is looked for in the first 64 KiB of the page. Readers without a
  // range read (the legacy S3 reader) keep the whole-file read; the bytes are
  // still sliced before decoding so only the prefix is ever decoded or parsed.
  const index = reader.getFileRange
    ? await reader.getFileRange(page.id, page.releaseId, 'index.html', 0, MAX_PREFIX - 1)
    : await reader.getFile(page.id, page.releaseId, 'index.html');
  if (!index) return;
  const headBytes = index.bytes.subarray(0, MAX_PREFIX);
  const truncated = headBytes.length === MAX_PREFIX;
  // A multi-byte character cut at the boundary decodes to U+FFFD, never a
  // throw; a data: icon whose closing quote lies beyond the prefix is
  // dropped below instead of being served truncated.
  const html = new TextDecoder().decode(headBytes);
  for (const href of iconLinks(html)) {
    if (/^data:/i.test(href)) {
      if (truncated && !hrefClosed(html, href)) continue;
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
