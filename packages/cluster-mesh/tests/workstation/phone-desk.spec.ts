/** The permission of one phone: code, key, numbers and the state of the workstation. */
import { randomBytes } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import * as durable from '../../src/workstation/local/h2a/runtime/identity/durable.js';
import { createPhoneDesk, PHONE_CALL_BUDGET_MS } from '../../src/workstation/local/h2a/runtime/remote-agent/phone.js';
import { issuePhoneCode, readPhoneKey } from '../../src/workstation/local/h2a/runtime/remote-agent/phone-code.js';
import { runRemoteControlVerb } from '../../src/workstation/local/h2a/runtime/remote-agent/service.js';
import { readRemoteSetting } from '../../src/workstation/local/remote-setting.js';
import { webauthnFixture } from '../identity/webauthn-fixture.js';
import { phoneDesk } from './fixtures/phone-desk.js';

const saved = (box: Awaited<ReturnType<typeof phoneDesk>>['box']) => readPhoneKey(box.env, readRemoteSetting(box.env)?.pairing ?? '');

it('authorizes one phone with the code of the workstation, once', async () => {
  const { box, state, first, value, created, authorize } = await phoneDesk();
  expect(await value('check', {})).toEqual({ allowed: false });
  expect(await first.ask('list', {})).toEqual({ op: 'list', code: 'no-key' });
  expect(await first.ask('begin', { code: 'AAAAAAAAAA' })).toEqual({ op: 'begin', code: 'code' });
  const { nonce } = await value('begin', { code: state.code }), other = await value('begin', { code: state.code });
  const device = webauthnFixture();
  const { fingerprint } = await value('allow', created(nonce, device));
  expect(await value('check', {})).toEqual({ allowed: true, fingerprint });
  expect(saved(box)).toMatchObject({ id: device.credentialId, counter: 0, be: false });
  expect(existsSync(join(dirname(box.setting), 'phone-code.json'))).toBe(false);
  for (const again of [nonce, other.nonce]) expect(await first.ask('allow', created(again))).toEqual({ op: 'allow', code: 'expired' });
  expect(await first.ask('begin', { code: state.code })).toEqual({ op: 'begin', code: 'code' });
  state.code = issuePhoneCode(box.env).code;
  const replaced = await authorize(webauthnFixture('another-phone'), { flags: 0x5d });
  expect(replaced.fingerprint).not.toBe(fingerprint);
  expect(saved(box)).toMatchObject({ id: replaced.device.credentialId, be: true });
});

it('keeps the former key after a refused one, a new code or the same credential', async () => {
  const { box, state, first, value, created, authorize } = await phoneDesk();
  const { device } = await authorize(), before = saved(box);
  state.code = issuePhoneCode(box.env).code;
  const begin = async () => (await value('begin', { code: state.code })).nonce;
  const nonce = await begin();
  expect(await first.ask('allow', created(nonce, webauthnFixture('other'), { flags: 0x41 }))).toEqual({ op: 'allow', code: 'proof' });
  expect(await first.ask('allow', created(nonce, webauthnFixture('other')))).toEqual({ op: 'allow', code: 'expired' });
  expect(await first.ask('allow', created(await begin(), device))).toEqual({ op: 'allow', code: 'proof' });
  const late = await begin();
  state.code = issuePhoneCode(box.env).code;
  expect(await first.ask('allow', created(late, webauthnFixture('other')))).toEqual({ op: 'allow', code: 'code' });
  expect(saved(box)).toEqual(before);
});

it('tells a failed write from an unconfirmed one, and no number survives a new key', async () => {
  const { box, state, first, value, created, authorize, list } = await phoneDesk();
  await authorize();
  const real = durable.replaceDurably;
  const write = vi.spyOn(durable, 'replaceDurably');
  for (const code of ['unavailable', 'uncertain'] as const) {
    state.code = issuePhoneCode(box.env).code;
    const { nonce } = await value('begin', { code: state.code }), listed = await list(), before = saved(box);
    write.mockImplementationOnce((...args) => { if (code === 'uncertain') real(...args); throw new Error('disk'); });
    expect(await first.ask('allow', created(nonce, webauthnFixture(code)))).toEqual({ op: 'allow', code });
    if (code === 'unavailable') expect(saved(box)).toEqual(before);
    else {
      expect(saved(box)!.id).not.toBe(before!.id);
      const b = (size: number) => randomBytes(size).toString('base64url');
      expect(await first.ask('share', { nonce: listed.nonce, pick: 'all', id: b(9), client: b(9), auth: b(37), signature: b(8), user: null }))
        .toEqual({ op: 'share', code: 'expired' });
    }
  }
});

it.each([[119_999, 'value'], [120_000, 'expired'], [-1, 'expired'], [null, 'unavailable']] as const)(
  'after %s ms, counting sleep, a number answers %s', async (elapsed, answer) => {
    const { state, first, value, created } = await phoneDesk();
    const { nonce } = await value('begin', { code: state.code });
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3_600_000); // The wall clock has no say.
    state.boot = elapsed === null ? null : 1_000 + elapsed;
    expect(await first.ask('allow', created(nonce))).toMatchObject(answer === 'value' ? { value: {} } : { code: answer });
  });

it('keeps eight numbers, which survive a new link and not a restart', async () => {
  const { state, options, first, link, value, created } = await phoneDesk();
  const nonces: string[] = [];
  for (let i = 0; i < 8; i += 1) nonces.push((await value('begin', { code: state.code })).nonce);
  expect(await first.ask('begin', { code: state.code })).toEqual({ op: 'begin', code: 'busy' });
  const restarted = link(), sent: unknown[] = [];
  await createPhoneDesk(options)({ ...restarted.port, send: body => { sent.push(body); return true; } }, { op: 'allow', args: created(nonces[1]!) });
  expect(sent).toEqual([{ op: 'allow', code: 'expired' }]);
  expect(await link().ask('allow', created(nonces[0]!))).toMatchObject({ op: 'allow', value: {} });
});

it('answers only known calls, and one at a time on a link', async () => {
  const { desk, first, link, state, authorize } = await phoneDesk();
  for (const body of [undefined, null, 'check', { op: 'other', args: {} }, { op: 'toString' }]) await desk(first.port, body);
  expect(first.sent).toEqual([]);
  expect(await first.ask('check', { more: 1 })).toEqual({ op: 'check', code: 'bad' });
  await authorize();
  const gate = Promise.withResolvers<void>();
  state.during = () => gate.promise;
  const slow = first.ask('list', {}).catch(() => undefined);
  await desk(first.port, { op: 'check', args: {} });
  expect(first.sent.at(-1)).toEqual({ op: 'check', code: 'busy' });
  expect(await link().ask('check', {})).toHaveProperty('value');
  gate.resolve();
  await slow;
  expect(first.sent.at(-1)).toMatchObject({ op: 'list', value: {} });
});

it('refuses every call while the worker may not serve, and after the switch is off', async () => {
  const { box, state, first, authorize } = await phoneDesk();
  await authorize();
  for (const [change, code] of [[{ refusal: 'automatic' }, 'automatic'], [{ refusal: 'blocked' }, 'blocked'], [{ serving: false }, 'blocked']] as const) {
    Object.assign(state, { refusal: undefined, serving: true }, change);
    for (const [op, args] of [['check', {}], ['begin', { code: state.code }], ['list', {}], ['undo', { grants: [[`n-${'1'.repeat(32)}`, 'A'.repeat(22)]] }]] as const) {
      expect(await first.ask(op, args)).toEqual({ op, code });
    }
  }
  Object.assign(state, { refusal: undefined, serving: true });
  expect(runRemoteControlVerb('down', box).ok).toBe(true);
  expect(await first.ask('list', {})).toEqual({ op: 'list', code: 'blocked' });
});

it('gives up after twenty seconds, and the late list never leaves', async () => {
  const { state, first, authorize } = await phoneDesk();
  await authorize();
  const gate = Promise.withResolvers<void>(), before = first.sent.length;
  state.during = () => gate.promise;
  const slow = first.ask('list', {});
  await vi.waitFor(() => expect(state.timers.size).toBe(1));
  expect(PHONE_CALL_BUDGET_MS).toBe(20_000);
  for (const run of state.timers) run();
  expect(first.sent.slice(before)).toEqual([{ op: 'list', code: 'unavailable' }]);
  gate.resolve();
  await slow;
  expect(first.sent).toHaveLength(before + 1);
});

it('answers unavailable for a damaged key file', async () => {
  const { box, first, authorize } = await phoneDesk();
  await authorize();
  writeFileSync(join(dirname(box.setting), 'phone-key.json'), '{}');
  for (const op of ['check', 'list']) expect(await first.ask(op, {})).toEqual({ op, code: 'unavailable' });
});
