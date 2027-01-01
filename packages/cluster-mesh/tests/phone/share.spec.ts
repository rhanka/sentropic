/** What a phone shares and withdraws. Every refusal leaves the share list as it was. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import * as durable from '../../src/workstation/local/h2a/runtime/identity/durable.js';
import { resolveExclusionsDir, setSessionExcluded } from '../../src/workstation/local/h2a/runtime/remote-agent/exclusions.js';
import { issuePhoneCode, readPhoneKey, savePhoneKey } from '../../src/workstation/local/h2a/runtime/remote-agent/phone-code.js';
import { KEPT_FOLDERS_FILENAME } from '../../src/workstation/local/h2a/runtime/remote-agent/share-all.js';
import { clearShareOptIn, setShareOptIn, shareStoreStamp } from '../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { presenceCatalogueSid } from '../../src/workstation/local/h2a/runtime/remote-agent/wire-ids.js';
import { readRemoteSetting } from '../../src/workstation/local/remote-setting.js';
import { webauthnFixture } from '../identity/webauthn-fixture.js';
import { named, phoneDesk, sid, terminal } from './phone-desk.js';

type Desk = Awaited<ReturnType<typeof phoneDesk>>;
const exclude = ({ box }: Desk, id: string) => { expect(setSessionExcluded(id, box).ok).toBe(true); };
function keep({ box }: Desk, text: string) {
  mkdirSync(resolveExclusionsDir(box), { recursive: true, mode: 0o700 });
  writeFileSync(join(resolveExclusionsDir(box), KEPT_FOLDERS_FILENAME), text, { mode: 0o600 });
}

describe('the order', () => {
  it('shares the group of the list in one write, then withdraws exactly that', async () => {
    const desk = await phoneDesk(['a', 'claude-c', 'off']);
    expect(setShareOptIn({ ...desk.box, sid: sid('before'), hostGeneration: 'g', incarnation: 'i' }).ok).toBe(true);
    expect(clearShareOptIn(sid('off'), desk.box).ok).toBe(true);
    const { device } = await desk.authorize(), before = desk.grants(), list = await desk.list();
    desk.state.rows.push(terminal('later'));
    const { grants } = await desk.value('share', desk.signed(list, device));
    expect(grants.map(([id]) => id)).toEqual([sid('a'), sid('claude-c')].sort());
    expect(desk.grants()).toEqual([...before, ...grants].sort());
    expect(desk.shared().entries.find(entry => entry.sid === sid('claude-c'))).toMatchObject({ historyConsent: 'masked-history-v3' });
    expect((await desk.list()).rows.map(row => row[0])).toEqual([sid('later'), sid('off')].sort());
    expect(await desk.first.ask('share', desk.signed(list, device))).toEqual({ op: 'share', code: 'expired' });
    expect(await desk.value('undo', { grants })).toEqual({ removed: 2 });
    expect(desk.grants()).toEqual(before);
    expect(desk.state.closed.sort()).toEqual(grants.map(([id]) => id).sort());
    expect((await desk.list()).rows.filter(row => row[5]).map(row => row[0])).toEqual([sid('later')]);
  });

  it('withdraws only what still has the same revision, without a key', async () => {
    const desk = await phoneDesk(['a', 'b']);
    const { device } = await desk.authorize();
    const { grants } = await desk.value('share', desk.signed(await desk.list(), device));
    const [moved, same] = grants;
    expect(setShareOptIn({ ...desk.box, sid: moved![0], hostGeneration: 'g2', incarnation: 'i2' }).ok).toBe(true);
    const newer = desk.grants().find(([id]) => id === moved![0]);
    expect(await desk.value('undo', { grants })).toEqual({ removed: 1 });
    expect(desk.grants()).toEqual([newer]);
    expect(desk.state.closed).toEqual([same![0]]);
    const stamp = shareStoreStamp(desk.box);
    expect(await desk.value('undo', { grants })).toEqual({ removed: 0 });
    expect(shareStoreStamp(desk.box)).toBe(stamp);
  });

  it('shares one session out of the group, and refuses an unknown or empty choice', async () => {
    const desk = await phoneDesk(['off']);
    expect(clearShareOptIn(sid('off'), desk.box).ok).toBe(true);
    const { device } = await desk.authorize();
    for (const pick of ['all', sid('other')]) {
      expect(await desk.first.ask('share', desk.signed(await desk.list(), device, pick))).toEqual({ op: 'share', code: 'bad' });
    }
    expect((await desk.value('share', desk.signed(await desk.list(), device, sid('off')))).grants).toHaveLength(1);
  });

  it.each<[string, string, (desk: Desk) => unknown]>([
    ['an excluded session', 'changed', desk => exclude(desk, sid('a'))],
    ['a new excluded alias', 'changed', desk => { desk.state.presences = [named('a', 'x')]; exclude(desk, presenceCatalogueSid('p-a')); }],
    ['a folder kept since', 'changed', desk => keep(desk, `${process.cwd()}\n`)],
    ['a damaged list of folders', 'unavailable', desk => keep(desk, 'damaged\n')],
    ['a revoked session', 'changed', desk => desk.state.revoked.add('a')],
    ['another conversation', 'changed', desk => { desk.state.conversation = 'two'; }],
    ['another incarnation', 'changed', desk => { desk.state.rows[0] = terminal('a', { incarnation: 'new' }); }],
    ['another tool', 'changed', desk => { desk.state.rows[0] = terminal('a', { cliHost: 'gemini' }); }],
    ['no tool any more', 'changed', desk => { desk.state.rows[0] = terminal('a', { cliHost: undefined }); }],
    ['a closed session', 'changed', desk => desk.state.rows.shift()],
    ['another write', 'changed', desk => setShareOptIn({ ...desk.box, sid: sid('else'), hostGeneration: 'g', incarnation: 'i' })],
    ['an incomplete inventory', 'unavailable', desk => { desk.state.complete = false; }],
    ['a stopped worker', 'blocked', desk => { desk.state.serving = false; }],
    ['another signature', 'proof', desk => { desk.state.code = 'forge'; }],
  ])('refuses everything after %s (%s)', async (_, code, change) => {
    const desk = await phoneDesk();
    const { device } = await desk.authorize(), list = await desk.list();
    change(desk);
    if (code === 'unavailable') vi.stubGlobal('setTimeout', (run: () => void) => { queueMicrotask(run); return 0; });
    const before = desk.grants();
    const order = desk.signed(list, desk.state.code === 'forge' ? webauthnFixture() : device);
    expect(await desk.first.ask('share', order)).toEqual({ op: 'share', code });
    expect(desk.grants()).toEqual(before);
    Object.assign(desk.state, { serving: true });
    expect(await desk.first.ask('share', order)).toEqual({ op: 'share', code: 'expired' });
  });

  it('stops during the last reading: nothing is written', async () => {
    const desk = await phoneDesk();
    const { device } = await desk.authorize(), list = await desk.list();
    desk.state.during = () => { desk.state.serving = false; };
    expect(await desk.first.ask('share', desk.signed(list, device))).toEqual({ op: 'share', code: 'blocked' });
    expect(desk.grants()).toEqual([]);
  });

  it('lets one of two browsers win with the same list state', async () => {
    const desk = await phoneDesk(), { device } = await desk.authorize(), other = desk.link();
    const lists = [await desk.list(), await desk.list(other)];
    const answers = await Promise.all([desk.first.ask('share', desk.signed(lists[0]!, device)), other.ask('share', desk.signed(lists[1]!, device))]);
    expect(answers.filter(answer => 'value' in answer!)).toHaveLength(1);
    expect(answers.filter(answer => 'code' in answer!)).toEqual([{ op: 'share', code: 'changed' }]);
    expect(desk.grants()).toHaveLength(2);
  });

  it('refuses a list read with a former key', async () => {
    const desk = await phoneDesk(), { device } = await desk.authorize(), list = await desk.list();
    desk.state.code = issuePhoneCode(desk.box.env).code;
    await desk.authorize(webauthnFixture('new'));
    expect(await desk.first.ask('share', desk.signed(list, device))).toEqual({ op: 'share', code: 'expired' });
    expect(desk.grants()).toEqual([]);
  });

  it('keeps a greater counter, and says uncertain when a visible write is not confirmed', async () => {
    const desk = await phoneDesk(), { device } = await desk.authorize();
    const real = durable.replaceDurably;
    vi.spyOn(durable, 'replaceDurably').mockImplementation((tmp, file, ...rest) => {
      real(tmp, file, ...rest);
      if (!file.endsWith('phone-key.json')) throw new Error('sync');
    });
    expect(await desk.first.ask('share', desk.signed(await desk.list(), device, 'all', 5))).toEqual({ op: 'share', code: 'uncertain' });
    expect(readPhoneKey(desk.box.env, readRemoteSetting(desk.box.env)!.pairing)?.counter).toBe(5);
    const grants = desk.grants() as [string, string][];
    expect(grants).toHaveLength(2);
    expect(await desk.first.ask('undo', { grants })).toEqual({ op: 'undo', code: 'uncertain' });
    expect(desk.grants()).toEqual([]);
    expect(desk.state.closed).toHaveLength(2);
  });

  it('still shares the chosen row when an unchosen session becomes excluded or kept', async () => {
    const desk = await phoneDesk(['a', 'b']);
    const { device } = await desk.authorize(), list = await desk.list();
    exclude(desk, sid('b'));
    const { grants } = await desk.value('share', desk.signed(list, device, sid('a')));
    expect(grants.map(([id]) => id)).toEqual([sid('a')]);
    expect(desk.grants().map(([id]) => id)).toEqual([sid('a')]);

    const desk2 = await phoneDesk(['a', 'b']);
    desk2.state.rows[1] = terminal('b', { pid: undefined });
    const auth2 = await desk2.authorize(), list2 = await desk2.list();
    const keptDir = join(desk2.box.base, 'kept-only');
    mkdirSync(keptDir, { mode: 0o700 });
    keep(desk2, `${keptDir}\n`);
    const shared = await desk2.value('share', desk2.signed(list2, auth2.device, sid('a')));
    expect(shared.grants.map(([id]) => id)).toEqual([sid('a')]);
    expect(await desk2.list()).toMatchObject({ rows: [], kept: 1 });
  });

  it('refuses with changed when the stored key counter advanced between list and share', async () => {
    const desk = await phoneDesk(), { device } = await desk.authorize(), list = await desk.list();
    const pairing = readRemoteSetting(desk.box.env)!.pairing;
    const saved = readPhoneKey(desk.box.env, pairing)!;
    savePhoneKey(desk.box.env, { ...saved, counter: 3 });
    expect(await desk.first.ask('share', desk.signed(list, device, 'all', 5))).toEqual({ op: 'share', code: 'changed' });
    expect(desk.grants()).toEqual([]);
    expect(readPhoneKey(desk.box.env, pairing)?.counter).toBe(3);
  });
});
