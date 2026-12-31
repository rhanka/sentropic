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
    default: return '';
  }
}

export type BundleReason = 'file-type' | 'file-content' | 'file-path' | 'file-twice' |
  'file-size' | 'total-size' | 'too-many' | 'no-index' | 'zip';
export type BundleIssue = { reason: BundleReason; path: string | null; message: string };

export class InvalidBundle extends Error {
  readonly issue: BundleIssue;
  constructor(issue: BundleIssue) {
    super(issue.message);
    this.issue = issue;
  }
}

export function bundleError(assets: readonly Asset[], requireEntry: boolean): string {
  return bundleIssue(assets, requireEntry)?.message ?? '';
}

export function bundleIssue(assets: readonly Asset[], requireEntry: boolean): BundleIssue | undefined {
  if (assets.length > maxFiles) return { reason: 'too-many', path: null, message: 'A release can contain up to 120 files.' };
  let bytes = 0;
  const paths = new Set<string>();
  for (const { path, size, mime } of assets) {
    if (!isAssetPath(path)) return { reason: 'file-path', path, message: 'File path is outside pages-site.v2.' };
    if (paths.has(path)) return { reason: 'file-twice', path, message: 'File paths must be unique.' };
    paths.add(path);
    if (!mime || assetMime(path) !== mime) return { reason: 'file-type', path, message: 'File type is outside pages-site.v2.' };
    if (!Number.isSafeInteger(size) || size < 0 || size > maxFileBytes) return { reason: 'file-size', path, message: 'A file can be up to 32 MiB.' };
    bytes += size;
  }
  if (bytes > maxReleaseBytes) return { reason: 'total-size', path: null, message: 'A release can be up to 64 MiB.' };
  if (requireEntry && !paths.has('index.html')) return { reason: 'no-index', path: null, message: 'Add index.html before publishing.' };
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
  return zipEntriesIssue(entries)?.message ?? '';
}

export function zipEntriesIssue(entries: readonly ZipEntry[]): BundleIssue | undefined {
  const assets: Asset[] = [];
  const paths = new Map<string, 'file' | 'directory'>();
  for (const { path, size, unixMode = 0, encrypted } of entries) {
    if (encrypted) return { reason: 'zip', path, message: 'Encrypted ZIP entries are not supported.' };
    const fileType = unixMode & 0o170000;
    if (fileType !== 0 && fileType !== 0o100000 && fileType !== 0o040000) {
      return { reason: 'file-type', path, message: 'ZIP entries must be regular files and directories.' };
    }
    const trailingSlash = path.endsWith('/');
    const directory = fileType === 0o040000 || trailingSlash;
    const name = trailingSlash ? path.slice(0, -1) : path;
    if (!isAssetPath(name) || name.includes(':')) return { reason: 'file-path', path, message: 'File path is outside pages-site.v2.' };
    if (paths.has(name)) return { reason: 'file-twice', path, message: 'File paths must be unique.' };
    paths.set(name, directory ? 'directory' : 'file');
    if (directory) {
      if (fileType === 0o100000 || size !== 0) return { reason: 'file-content', path, message: 'Directory entries must have no file data.' };
    } else {
      const basename = name.slice(name.lastIndexOf('/') + 1);
      assets.push({ path: name, size, mime: basename.includes('.') ? assetMime(basename) : '' });
      if (assets.length > maxFiles) return { reason: 'too-many', path: null, message: 'A release can contain up to 120 files.' };
    }
  }
  for (const name of paths.keys()) {
    for (let slash = name.lastIndexOf('/'); slash >= 0; slash = name.lastIndexOf('/', slash - 1)) {
      if (paths.get(name.slice(0, slash)) === 'file') return { reason: 'file-path', path: name, message: 'A ZIP entry cannot be inside a file.' };
    }
  }
  return bundleIssue(assets, true);
}
