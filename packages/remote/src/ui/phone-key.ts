const origins = new Set(['https://preprod.remote.sent-tech.ca', 'https://remote.sent-tech.ca']);
const decode = (value: string) => Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0));
const encode = (value: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(value))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');

export function phoneOrigin(win: Window) {
  const origin = win.location.origin;
  return win.isSecureContext && win.top === win && origins.has(origin) && 'PublicKeyCredential' in win &&
    typeof win.navigator.credentials?.create === 'function' && typeof win.navigator.credentials.get === 'function' ? origin : undefined;
}

export async function phoneChallenge(origin: string, list: { scope: string; stamp: string; nonce: string; id: string; rows: readonly (readonly [string, unknown, unknown, unknown, unknown, boolean, unknown])[] }, pick: string) {
  const rows = list.rows.filter(row => pick === 'all' ? row[5] : row[0] === pick).sort((a, b) => a[0] < b[0] ? -1 : Number(a[0] !== b[0]));
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([
    'remote.share.v1', origin, new URL(origin).hostname, list.scope, list.stamp, list.nonce, list.id, 'masked-history-v3', pick, rows,
  ]))));
}

export async function createPhoneKey(win: Window, rp: string, { nonce, user }: { nonce: string; user: string }, signal: AbortSignal) {
  const key = await win.navigator.credentials.create({ signal, publicKey: { rp: { id: rp, name: 'Remote' }, user: { id: decode(user), name: 'Remote', displayName: 'Remote' }, challenge: decode(nonce), pubKeyCredParams: [{ type: 'public-key', alg: -7 }], attestation: 'none', timeout: 120000, authenticatorSelection: { authenticatorAttachment: 'platform', residentKey: 'required', requireResidentKey: true, userVerification: 'required' } } }) as PublicKeyCredential | null;
  if (!key || key.type !== 'public-key' || key.id !== encode(key.rawId)) throw new Error('cancelled');
  const response = key.response as AuthenticatorAttestationResponse;
  return { nonce, id: key.id, client: encode(response.clientDataJSON), attestation: encode(response.attestationObject) };
}

export async function usePhoneKey(win: Window, rpId: string, nonce: string, pick: string, id: string, challenge: Uint8Array<ArrayBuffer>, signal: AbortSignal) {
  const key = await win.navigator.credentials.get({ signal, publicKey: { rpId, challenge, allowCredentials: [{ type: 'public-key', id: decode(id) }], userVerification: 'required', timeout: 120000 } }) as PublicKeyCredential | null;
  if (!key || key.type !== 'public-key' || key.id !== id || key.id !== encode(key.rawId)) throw new Error('cancelled');
  const response = key.response as AuthenticatorAssertionResponse;
  return { nonce, pick, id, client: encode(response.clientDataJSON), auth: encode(response.authenticatorData), signature: encode(response.signature), user: response.userHandle ? encode(response.userHandle) : null };
}
