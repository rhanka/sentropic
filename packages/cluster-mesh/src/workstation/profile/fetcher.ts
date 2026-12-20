import {
  REMOTE_PROFILE_MAX_BYTES,
  RemoteProfileError,
  verifyRemoteProfile,
  type RemoteClientProfile,
} from './schema.js';

export interface FetchAndPinProfileOptions {
  readonly profileUrl: string;
  readonly expectedSha256Hex: string;
  readonly preprodClusterId?: string;
  readonly previous?: RemoteClientProfile;
  readonly now?: () => number;
  readonly fetchImpl?: typeof fetch;
}

/**
 * Fetches a RemoteClientProfile over HTTPS only (redirects refused, 16 KiB cap),
 * verifies SHA-256 BEFORE JSON parsing, checks origin equality with the fetch
 * URL, and checks optional `--preprod <clusterId>` match.
 */
export async function fetchAndVerifyRemoteProfile(
  opts: FetchAndPinProfileOptions,
): Promise<{ readonly profile: RemoteClientProfile; readonly rawBytes: Uint8Array }> {
  let url: URL;
  try {
    url = new URL(opts.profileUrl);
  } catch {
    throw new RemoteProfileError('bad-url', 'profile URL is malformed');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
    throw new RemoteProfileError('insecure-url', 'profile URL must be bare HTTPS without credentials or fragment');
  }
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const response = await fetchFn(url.href, { method: 'GET', redirect: 'error' });
  if (!response.ok) {
    throw new RemoteProfileError('http-error', `profile fetch failed with HTTP ${response.status}`);
  }
  if (response.status >= 300 && response.status < 400) {
    throw new RemoteProfileError('redirect-refused', 'redirects are refused for client profile fetch');
  }
  const declared = Number(response.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > REMOTE_PROFILE_MAX_BYTES) {
    throw new RemoteProfileError('too-large', `profile exceeds ${REMOTE_PROFILE_MAX_BYTES} bytes`);
  }
  const rawBytes = await readBoundedBody(response, REMOTE_PROFILE_MAX_BYTES);
  const profile = verifyRemoteProfile(
    rawBytes,
    { kind: 'pinned', sha256: opts.expectedSha256Hex },
    { now: (opts.now ?? Date.now)(), previous: opts.previous, expectedOrigin: url.origin },
  );
  if (opts.preprodClusterId && profile.clusterId !== opts.preprodClusterId) {
    throw new RemoteProfileError('cluster-mismatch', 'profile clusterId does not match --preprod');
  }
  if (opts.preprodClusterId && profile.profile !== 'qualification') {
    throw new RemoteProfileError('preprod-profile', '--preprod requires a qualification profile');
  }
  return { profile, rawBytes };
}

async function readBoundedBody(response: Response, maxBytes: number): Promise<Uint8Array> {
  if (!response.body) {
    const buf = new Uint8Array(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new RemoteProfileError('too-large', `profile exceeds ${maxBytes} bytes`);
    }
    return buf;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new RemoteProfileError('too-large', `profile exceeds ${maxBytes} bytes`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}
