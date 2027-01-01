import { createHash, generateKeyPairSync, sign } from 'node:crypto';

const bytes = (...values: (number | Uint8Array)[]): Buffer => Buffer.concat(values.map((value) => typeof value === 'number' ? Buffer.from([value]) : Buffer.from(value)));
const head = (major: number, size: number): Buffer => size < 24 ? bytes(major * 32 + size) : size < 256 ? bytes(major * 32 + 24, size) : bytes(major * 32 + 25, size >> 8, size & 255);
const cbor = (value: string | number | Uint8Array | Map<unknown, unknown>): Buffer => {
  if (typeof value === 'number') return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (typeof value === 'string') { const text = Buffer.from(value); return bytes(head(3, text.length), text); }
  if (value instanceof Uint8Array) return bytes(head(2, value.length), value);
  return bytes(head(5, value.size), ...[...value].flatMap(([key, item]) => [cbor(key as string), cbor(item as string)]));
};
const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest();
const encoded = (value: Uint8Array) => Buffer.from(value).toString('base64url');
/** What a test may alter: the flags, the counter, the format, the algorithm, the signed credential and the client data. */
export interface Ceremony { flags?: number; counter?: number; fmt?: string; alg?: number; signedId?: Buffer; y?: Buffer; client?: Record<string, unknown> }
export const webauthnFixture = (name = 'real-verifier-credential') => {
  const key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }), jwk = key.publicKey.export({ format: 'jwk' });
  const cose = (alg = -7, y = Buffer.from(jwk.y!, 'base64url')) => cbor(new Map<number, unknown>([[1, 2], [3, alg], [-1, 1], [-2, Buffer.from(jwk.x!, 'base64url')], [-3, y]]));
  const publicKey = cose();
  const id = Buffer.from(name), credentialId = encoded(id);
  return {
    credentialId, publicKey,
    registration: (challenge: string, rp = 'example.test', origin = 'https://example.test', { flags = 0x45, counter = 0, fmt = 'none', alg, y, signedId = id, client = {} }: Ceremony = {}) => {
      const count = Buffer.alloc(4); count.writeUInt32BE(counter);
      const authData = bytes(sha(rp), flags, count, Buffer.alloc(16), 0, signedId.length, signedId, cose(alg, y));
      const attestation = cbor(new Map<string, unknown>([['fmt', fmt], ['attStmt', new Map()], ['authData', authData]]));
      return { id: credentialId, rawId: credentialId, type: 'public-key' as const, clientExtensionResults: {},
        response: { attestationObject: encoded(attestation), clientDataJSON: encoded(Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge, origin, ...client }))), transports: ['internal' as const] } };
    },
    assertion: (challenge: string, counter: number, uv = true, rp = 'example.test', origin = 'https://example.test', { flags = uv ? 5 : 1, client: changed = {} }: Ceremony = {}) => {
      const count = Buffer.alloc(4); count.writeUInt32BE(counter);
      const authData = bytes(sha(rp), flags, count), client = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin, ...changed }));
      return { id: credentialId, rawId: credentialId, type: 'public-key' as const, clientExtensionResults: {},
        response: { authenticatorData: encoded(authData), clientDataJSON: encoded(client), signature: encoded(sign('sha256', bytes(authData, sha(client)), key.privateKey)) } };
    },
  };
};
