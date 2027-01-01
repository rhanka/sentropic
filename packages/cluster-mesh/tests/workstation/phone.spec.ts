import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { isPhoneName, isPhoneReply, isPhoneRequest, phoneCodes, PHONE_CALL_ID } from '../../src/trunk/index.js';

const vector = JSON.parse(readFileSync(new URL('./fixtures/phone-v1.json', import.meta.url), 'utf8'));
const sha = (value: string) => createHash('sha256').update(value, 'utf8');
const b = (size: number) => Buffer.alloc(size, 7).toString('base64url');
const [nonce, id, user, client] = [b(32), b(20), b(16), b(90)];
const sid = (digit: string) => `n-${digit.repeat(32)}`;
const grants = [[sid('1'), b(16)], [sid('2'), b(16)]];
const rows = vector.order[9];
const list = { scope: vector.order[3], stamp: vector.order[4], nonce, id, rows, kept: 2, excluded: 1, other: 0 };
const share = { nonce, pick: 'all', id, client, auth: b(37), signature: b(70), user };

describe('the shared order of a phone', () => {
  it('has the same bytes, digest and challenge on both sides', () => {
    const bytes = JSON.stringify(vector.order);
    expect(Buffer.byteLength(bytes)).toBe(493);
    expect(sha(bytes).digest('hex')).toBe(vector.sha256);
    expect(sha(bytes).digest('base64url')).toBe(vector.challenge);
    expect(sha(JSON.stringify(vector.binding)).digest('hex')).toBe(vector.order[3]);
    expect(sha(vector.rawStamp).digest('hex')).toBe(vector.order[4]);
  });
});

describe('the closed phone bodies', () => {
  const requests = { check: {}, begin: { code: 'ABCD89EFGH' }, allow: { nonce, id, client, attestation: b(300) }, list: {}, share,
    undo: { grants } };
  const values = { check: { allowed: true, fingerprint: '8c97ad40514e62ab' }, begin: { nonce, user },
    allow: { fingerprint: '8c97ad40514e62ab' }, list, share: { grants }, undo: { removed: 2 } };

  it.each(Object.entries(requests))('accepts the request %s with exactly its fields', (op, args) => {
    expect(isPhoneRequest({ op, args })).toBe(true);
    expect(isPhoneRequest({ op, args: { ...args, more: 1 } })).toBe(false);
    expect(isPhoneRequest({ op, args, more: 1 })).toBe(false);
    for (const key of Object.keys(args)) expect(isPhoneRequest({ op, args: { ...args, [key]: undefined } })).toBe(false);
  });

  it.each(Object.entries(values))('accepts the answer %s with exactly its fields', (op, value) => {
    expect(isPhoneReply({ op, value })).toBe(true);
    expect(isPhoneReply({ op, value: { ...value, more: 1 } })).toBe(false);
    expect(isPhoneReply({ op, value, code: 'bad' })).toBe(false);
    for (const code of phoneCodes) expect(isPhoneReply({ op, code })).toBe(true);
    expect(isPhoneReply({ op, code: 'other' })).toBe(false);
  });

  it('refuses unknown calls and other types', () => {
    for (const value of [null, [], 'check', {}, { op: 'toString', args: {} }, { op: ['check'], args: {} }, { op: 'check', args: [] },
      { op: 'check', args: null }]) expect(isPhoneRequest(value)).toBe(false);
    expect(isPhoneReply({ op: 'check', value: { allowed: false } })).toBe(true);
    expect(isPhoneReply({ op: 'check', value: { allowed: false, fingerprint: '8c97ad40514e62ab' } })).toBe(false);
    expect(isPhoneReply({ op: 'check', value: { allowed: true } })).toBe(false);
  });

  it('refuses a code outside its alphabet and a binary field that is not canonical', () => {
    for (const code of ['ABCD89EFG', 'ABCD89EFGHJ', 'abcd89efgh', 'ABCD89EFG0', 'ABCD89EFGI', 'ABCD89EFGH\n']) {
      expect(isPhoneRequest({ op: 'begin', args: { code } })).toBe(false);
    }
    for (const wrong of [b(31), b(33), `${nonce}=`, `${nonce.slice(0, -1)}d`, `${nonce.slice(0, -1)}+`, `${nonce}\n`]) {
      expect(isPhoneRequest({ op: 'share', args: { ...share, nonce: wrong } })).toBe(false);
    }
    for (const args of [{ id: '' }, { id: b(1024) }, { client: b(1025) }, { auth: b(36) }, { auth: b(1025) }, { signature: b(7) },
      { signature: b(73) }, { user: b(15) }, { pick: 'ALL' }, { pick: sid('1').toUpperCase() }, { pick: `p-${'1'.repeat(32)}` }]) {
      expect(isPhoneRequest({ op: 'share', args: { ...share, ...args } })).toBe(false);
    }
    expect(isPhoneRequest({ op: 'share', args: { ...share, user: null, pick: sid('1') } })).toBe(true);
    expect(isPhoneRequest({ op: 'allow', args: { nonce, id, client, attestation: b(3073) } })).toBe(false);
  });

  it('keeps grants and rows sorted, unique and bounded', () => {
    const many = (size: number) => Array.from({ length: size }, (_, i) => [`n-${i.toString(16).padStart(32, '0')}`, b(16)]);
    for (const [wrong, ok] of [[many(64), true], [many(65), false], [[], false], [[grants[1], grants[0]], false],
      [[grants[0], grants[0]], false], [[[sid('1')]], false], [[[sid('1'), b(17)]], false]] as const) {
      expect(isPhoneRequest({ op: 'undo', args: { grants: wrong } })).toBe(ok);
    }
    const row = rows[0];
    const reply = (next: unknown) => isPhoneReply({ op: 'list', value: { ...list, rows: next } });
    expect(reply([])).toBe(true);
    expect(reply([...rows].reverse())).toBe(false);
    for (const [cell, value] of [[1, ''], [1, 'a b'], [2, 'x'.repeat(65)], [3, 'bash'], [4, 'other'], [5, 1], [6, '']] as const) {
      expect(reply([row.with(cell, value)])).toBe(false);
    }
    for (const kept of [-1, 1.5, 65536, '1']) expect(isPhoneReply({ op: 'list', value: { ...list, kept } })).toBe(false);
  });

  it('accepts only one short line of plain text as a name', () => {
    for (const name of ['Atlas', 'a'.repeat(40), 'Revue / tests', 'Été 🚀']) expect(isPhoneName(name)).toBe(true);
    for (const name of ['', ' ', 'a'.repeat(41), '🚀'.repeat(17), '"'.repeat(33), 'a\nb', 'a\u0085b', 'a\u202eb', 'a\u2028b', '\ud800',
      '/home/someone', 'see /srv', 'C:\\work', 'file://host', '\\\\host\\share']) expect(isPhoneName(name)).toBe(false);
  });

  it('numbers a call with a lowercase UUIDv4', () => {
    expect(PHONE_CALL_ID.test('c53ae880-1185-462b-80be-fd4a865ebe88')).toBe(true);
    for (const q of ['C53AE880-1185-462B-80BE-FD4A865EBE88', 'c53ae880-1185-162b-80be-fd4a865ebe88', '']) expect(PHONE_CALL_ID.test(q)).toBe(false);
  });
});
