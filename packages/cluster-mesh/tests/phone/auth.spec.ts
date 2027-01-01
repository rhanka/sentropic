import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { PhoneArgs } from '../../src/trunk/index.js';
import { verifyPhoneKey, verifyPhoneOrder } from '../../src/workstation/local/h2a/runtime/remote-agent/phone-auth.js';
import type { PhoneKey } from '../../src/workstation/local/h2a/runtime/remote-agent/phone-code.js';
import { webauthnFixture, type Ceremony } from '../identity/webauthn-fixture.js';

const sites = ['https://preprod.remote.sent-tech.ca', 'https://remote.sent-tech.ca'];
const origin = sites[0]!, rp = new URL(origin).hostname;
const b = (size: number) => randomBytes(size).toString('base64url');
const nonce = b(32), user = b(16);

describe('the key created by a phone', () => {
  const device = webauthnFixture();
  function created(ceremony: Ceremony = {}, site = origin, host = new URL(site).hostname, challenge = nonce): PhoneArgs<'allow'> {
    const { id, response } = device.registration(challenge, host, site, ceremony);
    return { nonce, id, client: response.clientDataJSON, attestation: response.attestationObject };
  }

  it.each(sites)('is accepted for %s with its verified bytes', async site => {
    const publicKey = Buffer.from(device.publicKey).toString('base64url');
    expect(await verifyPhoneKey(site, created({}, site))).toEqual({ id: device.credentialId, publicKey, be: false, counter: 0 });
    expect(await verifyPhoneKey(site, created({ flags: 0x5d, counter: 7 }, site))).toMatchObject({ be: true, counter: 7 });
  });

  it.each<[string, PhoneArgs<'allow'>]>([
    ['another number', created({}, origin, rp, b(32))],
    ['another origin', created({}, sites[1], rp)],
    ['another host', created({}, origin, 'sent-tech.ca')],
    ['another type', created({ client: { type: 'webauthn.get' } })],
    ['a frame of another site', created({ client: { crossOrigin: true } })],
    ['an unreadable frame field', created({ client: { crossOrigin: 'false' } })],
    ['a top page', created({ client: { topOrigin: origin } })],
    ['no person', created({ flags: 0x44 })],
    ['no verification', created({ flags: 0x41 })],
    ['a backup of a key that cannot have one', created({ flags: 0x55 })],
    ['another attestation', created({ fmt: 'packed' })],
    ['another algorithm', created({ alg: -257 })],
    ['a point off the curve', created({ y: Buffer.alloc(32, 1) })],
    ['a short point', created({ y: Buffer.alloc(31, 1) })],
    ['another signed identity', created({ signedId: Buffer.from('other') })],
    ['another sent identity', { ...created(), id: b(20) }],
    ['unreadable data', { ...created(), client: b(30), attestation: b(30) }],
  ])('is refused with %s', async (_, args) => { expect(await verifyPhoneKey(origin, args)).toBeUndefined(); });
});

describe('the order signed by a phone', () => {
  const device = webauthnFixture(), challenge = b(32);
  const saved: PhoneKey = { version: 1, scope: 'a'.repeat(64), pairing: 'b'.repeat(64), id: device.credentialId, user,
    publicKey: Buffer.from(device.publicKey).toString('base64url'), be: false, counter: 0 };
  function signed(counter = 0, ceremony: Ceremony = {}, site = origin, host = new URL(site).hostname, over = challenge): PhoneArgs<'share'> {
    const { id, response } = device.assertion(over, counter, true, host, site, ceremony);
    return { nonce, pick: 'all', id, client: response.clientDataJSON, auth: response.authenticatorData, signature: response.signature, user };
  }
  const verify = (args: PhoneArgs<'share'>, key: Partial<PhoneKey> = {}, site = origin) =>
    verifyPhoneOrder({ ...saved, ...key }, site, challenge, args);

  it.each(sites)('is accepted for %s, with or without the user handle', async site => {
    expect(await verify(signed(0, {}, site), {}, site)).toBe(0);
    expect(await verify({ ...signed(0, {}, site), user: null }, {}, site)).toBe(0);
  });

  it('asks a key of one device for a greater counter once it counts', async () => {
    for (const [stored, next, kept] of [[0, 0, 0], [0, 4, 4], [4, 5, 5], [4, 4, undefined], [4, 3, undefined], [4, 0, undefined]] as const) {
      expect(await verify(signed(next), { counter: stored })).toBe(kept);
    }
  });

  it('accepts any counter of a synced key and keeps the first one', async () => {
    for (const next of [0, 9, 9, 3]) expect(await verify(signed(next, { flags: 0x1d }), { be: true, counter: 7 })).toBe(7);
  });

  it.each<[string, PhoneArgs<'share'>, Partial<PhoneKey>?]>([
    ['other bytes', signed(0, {}, origin, rp, b(32))],
    ['another origin', signed(0, {}, sites[1], rp)],
    ['another host', signed(0, {}, origin, 'sent-tech.ca')],
    ['another type', signed(0, { client: { type: 'webauthn.create' } })],
    ['a frame of another site', signed(0, { client: { crossOrigin: true } })],
    ['a top page', signed(0, { client: { topOrigin: origin } })],
    ['no person', signed(0, { flags: 4 })],
    ['no verification', signed(0, { flags: 1 })],
    ['a backup of a key that cannot have one', signed(0, { flags: 0x15 })],
    ['a key that became synced', signed(0, { flags: 0x0d })],
    ['a key that is no longer synced', signed(0), { be: true }],
    ['another identity', { ...signed(), id: b(20) }],
    ['another user', { ...signed(), user: b(16) }],
    ['another signature', { ...signed(), signature: signed(1).signature }],
    ['the key of another device', signed(), { publicKey: Buffer.from(webauthnFixture().publicKey).toString('base64url') }],
    ['unreadable client data', { ...signed(), client: b(30) }],
  ])('is refused with %s', async (_, args, key) => { expect(await verify(args, key)).toBeUndefined(); });
});
