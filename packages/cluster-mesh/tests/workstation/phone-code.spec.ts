import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import * as durable from '../../src/workstation/local/h2a/runtime/identity/durable.js';
import { issuePhoneCode, matchPhoneCode, phoneCodeDigest, phoneFingerprint, readPhoneKey, redeemPhoneCode, savePhoneKey,
  type PhoneKey } from '../../src/workstation/local/h2a/runtime/remote-agent/phone-code.js';
import { runRemoteControlVerb } from '../../src/workstation/local/h2a/runtime/remote-agent/service.js';
import { readRemoteControlStatus, remoteControlStatusLine } from '../../src/workstation/local/h2a/runtime/remote-agent/status.js';
import { readRemoteSetting } from '../../src/workstation/local/remote-setting.js';
import { day, epoch, pairedBox } from './fixtures/auto-start.js';

async function armed() {
  const box = pairedBox();
  await box.enable();
  const folder = dirname(box.setting), { pairing } = readRemoteSetting(box.env)!;
  const key = (id: string): PhoneKey => ({
    version: 1, scope: 'a'.repeat(64), pairing, id: Buffer.from(id).toString('base64url'),
    user: Buffer.alloc(16, 1).toString('base64url'), publicKey: Buffer.from(`${id}-key`).toString('base64url'), be: true, counter: 0,
  });
  return { box, pairing, key, code: join(folder, 'phone-code.json'), file: join(folder, 'phone-key.json') };
}

it('recognizes only the latest code, strictly before its end', async () => {
  const { box, code } = await armed();
  const first = phoneCodeDigest(issuePhoneCode(box.env, epoch).code);
  const second = phoneCodeDigest(issuePhoneCode(box.env, epoch).code);
  expect(matchPhoneCode(box.env, first, epoch)).toBeUndefined();
  const match = `${second} ${new Date(epoch + 14 * day).toISOString()}`;
  expect(matchPhoneCode(box.env, second, epoch)).toBe(match);
  expect(matchPhoneCode(box.env, second, epoch + 14 * day - 1)).toBe(match);
  expect(matchPhoneCode(box.env, second, epoch + 14 * day)).toBeUndefined();
  const saved = JSON.parse(readFileSync(code, 'utf8'));
  for (const wrong of [{ version: 2 }, { digest: 'x' }, { expiresAt: 'soon' }, { expiresAt: '2030-01-01' }, { extra: 1 }]) {
    writeFileSync(code, JSON.stringify({ ...saved, ...wrong }));
    expect(() => matchPhoneCode(box.env, second, epoch)).toThrow();
  }
});

it('spends the code, then replaces the former key', async () => {
  const { box, pairing, key, code, file } = await armed();
  expect(readPhoneKey(box.env, pairing)).toBeUndefined();
  savePhoneKey(box.env, key('first'));
  const published = vi.fn(() => expect(existsSync(code)).toBe(false));
  redeemPhoneCode(box.env, key('second'), published);
  expect(published).toHaveBeenCalledOnce();
  expect(readPhoneKey(box.env, pairing)).toEqual(key('second'));
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(() => redeemPhoneCode(box.env, key('third'), published)).toThrow();
  expect(readPhoneKey(box.env, pairing)).toEqual(key('second'));
});

it('keeps the former key when the new one cannot be written, and the code stays spent', async () => {
  const { box, pairing, key, code } = await armed();
  savePhoneKey(box.env, key('first'));
  vi.spyOn(durable, 'replaceDurably').mockImplementationOnce(() => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); });
  const published = vi.fn();
  expect(() => redeemPhoneCode(box.env, key('second'), published)).toThrow('full');
  expect(published).not.toHaveBeenCalled();
  expect(existsSync(code)).toBe(false);
  expect(readPhoneKey(box.env, pairing)).toEqual(key('first'));
});

it('ignores the key of another pairing and refuses a damaged file', async () => {
  const { box, pairing, key, file } = await armed();
  savePhoneKey(box.env, key('first'));
  expect(readPhoneKey(box.env, 'c'.repeat(64))).toBeUndefined();
  for (const wrong of [{ version: 2 }, { id: '' }, { id: 'AB' }, { id: 'first' }, { user: 'dXNlcg' }, { be: 1 }, { counter: -1 },
    { counter: 2 ** 32 }, { publicKey: null }, { publicKey: 'AB' }, { scope: 1 }, { extra: 1 }]) {
    writeFileSync(file, JSON.stringify({ ...key('first'), ...wrong }));
    expect(() => readPhoneKey(box.env, pairing)).toThrow();
  }
  writeFileSync(file, JSON.stringify(key('first')));
  chmodSync(file, 0o644);
  expect(() => readPhoneKey(box.env, pairing)).toThrow();
});

it('shows the fingerprint in the status while automatic start is on, and nothing else of the key', async () => {
  const { box, key } = await armed();
  const line = () => remoteControlStatusLine(readRemoteControlStatus(box));
  expect(line()).not.toContain('phone=');
  savePhoneKey(box.env, key('first'));
  expect(line()).toContain(` phone=${phoneFingerprint(key('first'))}`);
  expect(phoneFingerprint(key('first'))).toMatch(/^[0-9a-f]{16}$/);
  expect(JSON.stringify(readRemoteControlStatus(box))).not.toContain(key('first').publicKey);
  expect(runRemoteControlVerb('down', box).ok).toBe(true);
  expect(line()).not.toContain('phone=');
});
