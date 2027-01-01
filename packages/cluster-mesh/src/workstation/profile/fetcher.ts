import {
  parseDiscoveredRemoteProfile,
  REMOTE_PROFILE_MAX_BYTES,
  RemoteProfileError,
  verifyRemoteProfile,
  type RemoteClientProfile,
} from './schema.js';

export interface FetchAndPinProfileOptions {
  readonly profileUrl: string;
  readonly expectedSha256Hex?: string;
  readonly siteOrigin?: string;
  readonly preprodClusterId?: string;
  readonly previous?: RemoteClientProfile;
  readonly now?: () => number;
  readonly fetchImpl?: typeof fetch;
}

/** Fetch a profile with either an out-of-band pin or direct same-site HTTPS discovery. */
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
  if (opts.expectedSha256Hex === undefined && (
    !opts.siteOrigin || url.href !== opts.siteOrigin + '/enrolment/v1/profile'
  )) {
    throw new RemoteProfileError('untrusted', 'site discovery requires the site profile URL');
  }
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const response = await fetchFn(url.href, {
    method: 'GET', redirect: opts.expectedSha256Hex === undefined ? 'manual' : 'error', signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    throw new RemoteProfileError('http-error', `profile fetch failed with HTTP ${response.status}`);
  }
  const declared = Number(response.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > REMOTE_PROFILE_MAX_BYTES) {
    throw new RemoteProfileError('too-large', `profile exceeds ${REMOTE_PROFILE_MAX_BYTES} bytes`);
  }
  const rawBytes = await readBoundedBody(response, REMOTE_PROFILE_MAX_BYTES);
  const validation = { now: (opts.now ?? Date.now)(), previous: opts.previous, expectedOrigin: url.origin };
  const profile = opts.expectedSha256Hex === undefined
    ? parseDiscoveredRemoteProfile(rawBytes, validation)
    : verifyRemoteProfile(rawBytes, { kind: 'pinned', sha256: opts.expectedSha256Hex }, validation);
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
