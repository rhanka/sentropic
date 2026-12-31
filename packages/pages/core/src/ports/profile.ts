import type { Asset } from './pages.ts';

// @sentropic/artifacts 0.2.34 caps profiles at 32 MiB per file and 64 MiB per release.
export const maxFileBytes = 32 * 1024 * 1024;
export const maxFiles = 120;
export const maxReleaseBytes = 64 * 1024 * 1024;
export const reservedFirstSegments = ['api', '__artifacts', '__reader', 'livez', 'health', '_reader'] as const;
const reserved = new Set<string>(reservedFirstSegments);

function isAssetPath(path: string): boolean {
  const segments = path.split('/');
  return !reserved.has(segments[0]) && segments.every((segment) =>
    segment && segment !== '.' && segment !== '..' && !/[\\%?#\u0000-\u001f\u007f]/u.test(segment));
}

export function assetMime(path: string): string {
  switch (path.split('.').at(-1)?.toLowerCase()) {
    case 'html': return 'text/html';
    case 'css': return 'text/css';
    case 'js': case 'mjs': return 'text/javascript';
    case 'json': return 'application/json';
    case 'svg': return 'image/svg+xml';
    case 'ico': return 'image/x-icon';
    case 'png': return 'image/png';
    case 'woff2': return 'font/woff2';
    case 'mp4': return 'video/mp4';
    case 'webm': return 'video/webm';
    default: return '';
  }
}

export function bundleError(assets: readonly Asset[], requireEntry: boolean): string {
  if (assets.length > maxFiles) return 'A release can contain up to 120 files.';
  let bytes = 0;
  const paths = new Set<string>();
  for (const { path, size, mime } of assets) {
    if (!isAssetPath(path)) return 'File path is outside pages-site.v2.';
    if (paths.has(path)) return 'File paths must be unique.';
    paths.add(path);
    if (!mime || assetMime(path) !== mime) return 'File type is outside pages-site.v2.';
    if (!Number.isSafeInteger(size) || size < 0 || size > maxFileBytes) return 'A file can be up to 32 MiB.';
    bytes += size;
  }
  if (bytes > maxReleaseBytes) return 'A release can be up to 64 MiB.';
  if (requireEntry && !paths.has('index.html')) return 'Add index.html before publishing.';
  return '';
}

export type ZipEntry = {
  path: string;
  /** Uncompressed size in bytes. */
  size: number;
  /** UNIX mode from the upper 16 bits of the ZIP external attributes, when present. */
  unixMode?: number;
  encrypted?: boolean;
};

/** Validate decoded ZIP entry metadata before inflating file data. */
export function zipEntriesError(entries: readonly ZipEntry[]): string {
  const assets: Asset[] = [];
  const paths = new Map<string, 'file' | 'directory'>();
  for (const { path, size, unixMode = 0, encrypted } of entries) {
    if (encrypted) return 'Encrypted ZIP entries are not supported.';
    const fileType = unixMode & 0o170000;
    if (fileType !== 0 && fileType !== 0o100000 && fileType !== 0o040000) {
      return 'ZIP entries must be regular files and directories.';
    }
    const trailingSlash = path.endsWith('/');
    const directory = fileType === 0o040000 || trailingSlash;
    const name = trailingSlash ? path.slice(0, -1) : path;
    if (!isAssetPath(name) || name.includes(':')) return 'File path is outside pages-site.v2.';
    if (paths.has(name)) return 'File paths must be unique.';
    paths.set(name, directory ? 'directory' : 'file');
    if (directory) {
      if (fileType === 0o100000 || size !== 0) return 'Directory entries must have no file data.';
    } else {
      const basename = name.slice(name.lastIndexOf('/') + 1);
      assets.push({ path: name, size, mime: basename.includes('.') ? assetMime(basename) : '' });
      if (assets.length > maxFiles) return 'A release can contain up to 120 files.';
    }
  }
  for (const name of paths.keys()) {
    for (let slash = name.lastIndexOf('/'); slash >= 0; slash = name.lastIndexOf('/', slash - 1)) {
      if (paths.get(name.slice(0, slash)) === 'file') return 'A ZIP entry cannot be inside a file.';
    }
  }
  return bundleError(assets, true);
}
