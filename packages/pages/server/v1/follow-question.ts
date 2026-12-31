import { createPublicKey, verify } from 'node:crypto';

// The follow question of contract pages-follow-v1, checked alone: form, then
// time, then signature. The key acceptance itself (who follows this page) is
// the follow service's work. The signed bytes are eight lines joined by \n
// with no final newline; never h2a's JSON signing.
const ARTIFACT_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const INSTANCE = /^[a-z0-9._-]{1,32}:[a-z0-9._-]{1,128}:[0-9a-f]{12}$/;
const KEY_TEXT = /^[A-Za-z0-9_-]{43}$/;
const TIME_TEXT = /^[1-9][0-9]{12}$/;
const SIGNATURE_TEXT = /^[A-Za-z0-9_-]{86}$/;
export const FOLLOW_MAX_SKEW_MS = 300_000;

export type FollowCheck = { ok: true; instance: string; key: string; time: number; stored: number } |
  { ok: false; status: 400 | 403; code: 'invalid_request' | 'bad_time' | 'bad_signature' };

const canonical = (text: string, bytes: number) => {
  const decoded = Buffer.from(text, 'base64url');
  return decoded.length === bytes && decoded.toString('base64url') === text;
};

/** The form of a follow key: 32 bytes, base64url without padding, canonical. */
export const isFollowKey = (value: unknown): value is string =>
  typeof value === 'string' && KEY_TEXT.test(value) && canonical(value, 32);

export function checkFollowQuestion(input: {
  headers: (name: string) => readonly string[] | undefined;
  origin: string;
  artifactId: string;
  now: number;
}): FollowCheck {
  const invalid: FollowCheck = { ok: false, status: 400, code: 'invalid_request' };
  if (!ARTIFACT_ID.test(input.artifactId)) return invalid;
  const single = (name: string) => {
    const values = input.headers(name);
    return values?.length === 1 ? values[0] : undefined;
  };
  const instance = single('x-pages-follow-instance');
  const key = single('x-pages-follow-key');
  const time = single('x-pages-follow-time');
  const stored = single('x-pages-follow-stored');
  const signature = single('x-pages-follow-signature');
  if (!instance || !INSTANCE.test(instance) || !isFollowKey(key) || !time || !TIME_TEXT.test(time) ||
      !stored || !(stored === '0' || TIME_TEXT.test(stored)) ||
      !signature || !SIGNATURE_TEXT.test(signature) || !canonical(signature, 64)) return invalid;
  const timeMs = Number(time);
  if (Math.abs(input.now - timeMs) > FOLLOW_MAX_SKEW_MS) return { ok: false, status: 403, code: 'bad_time' };
  const text = ['pages-follow-v1', 'GET', input.origin, input.artifactId, instance, key, time, stored].join('\n');
  let accepted = false;
  try {
    accepted = verify(null, Buffer.from(text, 'utf8'),
      createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: key }, format: 'jwk' }),
      Buffer.from(signature, 'base64url'));
  } catch { accepted = false; }
  if (!accepted) return { ok: false, status: 403, code: 'bad_signature' };
  return { ok: true, instance, key, time: timeMs, stored: Number(stored) };
}
