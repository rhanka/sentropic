import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { test } from 'node:test';
import { checkFollowQuestion, FOLLOW_MAX_SKEW_MS, type FollowCheck } from '../server/v1/follow-question.ts';

// The invented key pair of the contract vector: never register or accept it.
const SEED = '0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20';
const privateKey = createPrivateKey({ key: Buffer.from('302e020100300506032b657004220420' + SEED, 'hex'), format: 'der', type: 'pkcs8' });
const key = createPublicKey(privateKey).export({ format: 'jwk' }).x as string;
const origin = 'https://pages.sent-tech.ca';
const artifactId = '0f9b6c1e-2d3a-4b5c-8d6e-7f8091a2b3c4';
const base = {
  'x-pages-follow-instance': 'claude:pages-demo:0123456789ab', 'x-pages-follow-key': key,
  'x-pages-follow-time': '1798459200000', 'x-pages-follow-stored': '1798459140000',
};
const signedText = (values: Record<string, string>) => ['pages-follow-v1', 'GET', origin, artifactId,
  values['x-pages-follow-instance'], values['x-pages-follow-key'], values['x-pages-follow-time'],
  values['x-pages-follow-stored']].join('\n');
const signatureFor = (values: Record<string, string>) => sign(null, Buffer.from(signedText(values), 'utf8'), privateKey).toString('base64url');
const VECTOR_SIGNATURE = 'hACds415aLvyGYFMAuhLxYqmUPiNu_fk5F1gfvnyeN_a2gaDgWoQLDxucfiJ8SOXHSz4-5-tKp3Tra_o3pCdBQ';
const check = (overrides: Record<string, string[] | undefined> = {}, now = 1_798_459_200_000, page = artifactId) => {
  const record: Record<string, string | undefined> = { ...base, 'x-pages-follow-signature': VECTOR_SIGNATURE };
  for (const [name, value] of Object.entries(overrides)) record[name] = value?.[0];
  return checkFollowQuestion({ headers: (name) => {
    if (name in overrides) return overrides[name];
    const value = record[name];
    return value === undefined ? undefined : [value];
  }, origin, artifactId: page, now });
};
const refused = (result: FollowCheck, status: number, code: string) =>
  assert.deepEqual(result, { ok: false, status, code });

test('the contract vector passes, character by character', () => {
  assert.equal(key, 'ebVWLo_mVPlAeLES6KmLp5AfhTrmlb7X4OORC60ElmQ');
  assert.equal(Buffer.from(key, 'base64url').toString('hex'), '79b5562e8fe654f94078b112e8a98ba7901f853ae695bed7e0e3910bad049664');
  assert.equal(signatureFor(base), VECTOR_SIGNATURE);
  assert.deepEqual(check(), { ok: true, instance: base['x-pages-follow-instance'], key, time: 1798459200000, stored: 1798459140000 });
});

test('a missing, repeated or misshapen header is invalid_request, before anything else', () => {
  refused(check({ 'x-pages-follow-key': undefined }), 400, 'invalid_request');
  refused(check({ 'x-pages-follow-time': ['1798459200000', '1798459200000'] }), 400, 'invalid_request');
  refused(check({ 'x-pages-follow-instance': ['Claude:pages-demo:0123456789ab'] }), 400, 'invalid_request');
  refused(check({ 'x-pages-follow-key': [key + 'A'] }), 400, 'invalid_request');
  refused(check({ 'x-pages-follow-key': [key.slice(0, -1) + 'R'] }), 400, 'invalid_request');
  refused(check({ 'x-pages-follow-time': ['01798459200000'] }), 400, 'invalid_request');
  refused(check({ 'x-pages-follow-stored': ['00'] }), 400, 'invalid_request');
  refused(check({ 'x-pages-follow-signature': [VECTOR_SIGNATURE.slice(0, -1) + 'R'] }), 400, 'invalid_request');
  refused(check({}, 1_798_459_200_000, artifactId.toUpperCase()), 400, 'invalid_request');
  refused(check({ 'x-pages-follow-time': ['1'] }, 1_798_459_200_000 + FOLLOW_MAX_SKEW_MS + 1), 400, 'invalid_request');
});

test('a time more than five minutes away is bad_time, boundary included, before the signature', () => {
  const stale = { ...base, 'x-pages-follow-time': String(1_798_459_200_000 - FOLLOW_MAX_SKEW_MS - 1) };
  const staleSig = signatureFor(stale);
  refused(check({ 'x-pages-follow-time': [stale['x-pages-follow-time']], 'x-pages-follow-signature': [staleSig] }),
    403, 'bad_time');
  refused(check({ 'x-pages-follow-time': [stale['x-pages-follow-time']] }), 403, 'bad_time');
  const edge = { ...base, 'x-pages-follow-time': String(1_798_459_200_000 - FOLLOW_MAX_SKEW_MS) };
  assert.equal(check({ 'x-pages-follow-time': [edge['x-pages-follow-time']],
    'x-pages-follow-signature': [signatureFor(edge)] }).ok, true);
});

test('a wrong signature is bad_signature: changed line, final newline, JSON signing', () => {
  refused(check({ 'x-pages-follow-signature': ['A' + VECTOR_SIGNATURE.slice(1)] }), 403, 'bad_signature');
  const otherStored = { ...base, 'x-pages-follow-stored': '1798459200000' };
  refused(check({ 'x-pages-follow-signature': [signatureFor(otherStored)] }), 403, 'bad_signature');
  const withNewline = sign(null, Buffer.from(signedText(base) + '\n', 'utf8'), privateKey).toString('base64url');
  refused(check({ 'x-pages-follow-signature': [withNewline] }), 403, 'bad_signature');
  const json = sign(null, Buffer.from(JSON.stringify(signedText(base)), 'utf8'), privateKey).toString('base64url');
  refused(check({ 'x-pages-follow-signature': [json] }), 403, 'bad_signature');
});
