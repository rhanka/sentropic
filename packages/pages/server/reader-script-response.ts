import { brotliCompressSync, constants, gzipSync } from 'node:zlib';

const encodings = ['br', 'gzip', 'identity'] as const;
type Encoding = typeof encodings[number];

function encodingQualities(header: string) {
  const qualities = new Map<string, number>();
  for (const item of header.split(',')) {
    const match = /^([a-z0-9*!#$%&'+.^_`|~-]+)(?:\s*;\s*q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?$/i.exec(item.trim());
    if (!match) continue;
    const coding = match[1].toLowerCase();
    const quality = Number(match[2] ?? 1);
    qualities.set(coding, Math.max(qualities.get(coding) ?? 0, quality));
  }

  return qualities;
}

// The nginx path can require a literal gzip coding to match the native filter.
export function acceptsGzip(header = '', wildcard = true): boolean {
  const qualities = encodingQualities(header);
  const gzip = qualities.get('gzip') ?? (wildcard ? qualities.get('*') ?? 0 : 0);
  return gzip > 0 && gzip >= (qualities.get('identity') ?? 0);
}

function selectEncoding(header: string): Encoding | undefined {
  const qualities = encodingQualities(header);
  const wildcard = qualities.get('*');
  let selected: Encoding | undefined;
  let highestQuality = 0;
  for (const coding of encodings) {
    const quality = qualities.get(coding) ?? (coding === 'identity' ? 0 : wildcard ?? 0);
    if (quality > highestQuality) {
      selected = coding;
      highestQuality = quality;
    }
  }
  // Implicit identity is the fallback unless explicitly excluded.
  return selected ?? (qualities.get('identity') === 0 || wildcard === 0 ? undefined : 'identity');
}

export function prepareReaderScript(identity: Buffer<ArrayBuffer>, extraHeaders?: HeadersInit) {
  const variants = {
    identity,
    br: brotliCompressSync(identity, { params: { [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY } }),
    gzip: gzipSync(identity, { level: constants.Z_BEST_COMPRESSION }),
  };
  return (acceptEncoding = '') => {
    const coding = selectEncoding(acceptEncoding);
    if (!coding) return Response.json({ code: 'not_acceptable' }, { status: 406 });
    const bytes = variants[coding];
    const headers = new Headers(extraHeaders);
    headers.set('Content-Type', 'text/javascript; charset=utf-8');
    headers.set('Content-Length', String(bytes.length));
    if (coding !== 'identity') headers.set('Content-Encoding', coding);
    return new Response(bytes, { headers });
  };
}
