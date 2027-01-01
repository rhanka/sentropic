import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import * as durable from '../../src/workstation/local/h2a/runtime/identity/durable.js';
import { disableRemoteModule } from '../../src/workstation/local/remote-module.js';
import { readRemoteSetting } from '../../src/workstation/local/remote-setting.js';
import { runRemoteControlVerb } from '../../src/workstation/local/h2a/runtime/remote-agent/service.js';
import { readRemoteControlServingState } from '../../src/workstation/local/h2a/runtime/remote-agent/serving-state.js';
import { readShareAllowlist, setShareOptIn } from '../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { nativeCatalogueSid } from '../../src/workstation/local/h2a/runtime/remote-agent/wire-ids.js';
import { pairedBox } from './fixtures/auto-start.js';

/** `changed` runs after each rename or removal, `copying` before each copy. */
const disk = vi.hoisted(() => ({ changed: undefined as (() => void) | undefined, copying: undefined as (() => void) | undefined }));
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>();
  const watched = {
    renameSync: (...args: Parameters<typeof fs.renameSync>) => { fs.renameSync(...args); disk.changed?.(); },
    unlinkSync: (...args: Parameters<typeof fs.unlinkSync>) => { fs.unlinkSync(...args); disk.changed?.(); },
    rmSync: (...args: Parameters<typeof fs.rmSync>) => { fs.rmSync(...args); disk.changed?.(); },
    copyFileSync: (...args: Parameters<typeof fs.copyFileSync>) => { disk.copying?.(); fs.copyFileSync(...args); },
  };
  return { ...fs, ...watched, default: { ...fs, ...watched } };
});

type Files = Record<string, { mode: number; text: string | null }>;

/** Everything on the disk except the locks, whose holder a crash ends, and the files that no name reaches yet. */
function read(base: string): Files {
  const names = (readdirSync(base, { recursive: true }) as string[]).filter(name => !/\.lock|\.tmp/.test(name)).sort();
  return Object.fromEntries(names.map(name => {
    const stat = lstatSync(join(base, name));
    return [name, { mode: stat.mode & 0o7777, text: stat.isDirectory() ? null : readFileSync(join(base, name), 'utf8') }];
  }));
}

const contents = (base: string) => Object.entries(read(base)).filter(([, { text }]) => text !== null);

function restore(base: string, files: Files): void {
  for (const name of readdirSync(base)) rmSync(join(base, name), { recursive: true, force: true });
  for (const [name, { mode, text }] of Object.entries(files)) {
    if (text === null) mkdirSync(join(base, name)); else writeFileSync(join(base, name), text);
    chmodSync(join(base, name), mode);
  }
}

function share(box: ReturnType<typeof pairedBox>) {
  expect(setShareOptIn({ ...box, sid: nativeCatalogueSid('ended'), hostGeneration: 'g', incarnation: 'i' }).ok).toBe(true);
}

it.each(['down', 'disable'])('no share returns after a %s interrupted after any of its writes', async stop => {
  const box = pairedBox();
  onTestFinished(() => { disk.changed = undefined; });
  await box.enable();
  share(box);
  const crashes: Files[] = [];
  disk.changed = () => {
    // Before its first write, the stop has not been recorded at all.
    if (readRemoteControlServingState(box.root).serving && existsSync(box.setting)) return;
    const files = read(box.base);
    if (JSON.stringify(files) !== JSON.stringify(crashes.at(-1))) crashes.push(files);
  };
  if (stop === 'down') expect(runRemoteControlVerb('down', box).ok).toBe(true);
  else await disableRemoteModule(box.env);
  disk.changed = undefined;
  expect(crashes.length).toBeGreaterThan(2);
  let left = 0;
  for (const files of crashes) {
    restore(box.base, files);
    const shares = readShareAllowlist(box);
    if (shares.ok && shares.file.entries.length) left++;
    await box.enable();
    expect(readShareAllowlist(box)).toMatchObject({ file: { entries: [] } });
    expect((await box.prepare()).automatic.selected()).toBe(true);
  }
  // Some of these crashes did leave the share on the disk.
  expect(left).toBeGreaterThan(0);
});

it.each([['first start', 4], ['after down', 7], ['another code', 2]] as const)(
  'a full disk at any step of autostart leaves the state as it was (%s)', async (state, steps) => {
    const box = pairedBox();
    onTestFinished(() => { disk.copying = undefined; });
    if (state !== 'first start') await box.enable();
    if (state === 'after down') expect(runRemoteControlVerb('down', box).ok).toBe(true);
    const before = contents(box.base);
    let step = 0;
    let failing = 0;
    const underLock: boolean[] = [];
    const write = durable.replaceDurably;
    // The copies of the former files need room too.
    const room = () => { if (++step === failing) throw Object.assign(new Error('full'), { code: 'ENOSPC' }); };
    disk.copying = room;
    vi.spyOn(durable, 'replaceDurably').mockImplementation((...args) => {
      if (args[1].endsWith('phone-code.json')) underLock.push(existsSync(box.setting + '.lock'));
      room();
      write(...args);
    });
    for (failing = 1; ; failing++) {
      step = 0;
      const done = await box.enable().then(() => true, error => { expect(error).toMatchObject({ code: 'remote-storage-full' }); return false; });
      if (done) break;
      expect(contents(box.base)).toEqual(before);
    }
    expect(failing - 1).toBe(steps);
    expect(underLock.length).toBeGreaterThan(0);
    expect(underLock).not.toContain(false);
    expect(Object.keys(read(box.base)).filter(name => name.endsWith('.previous'))).toEqual([]);
    expect((await box.prepare()).automatic.selected()).toBe(true);
  });

it('closes Remote again when its reopening is not confirmed on the disk', async () => {
  const box = pairedBox();
  await box.enable();
  expect(runRemoteControlVerb('down', box).ok).toBe(true);
  const write = durable.replaceDurably;
  let failed = false;
  vi.spyOn(durable, 'replaceDurably').mockImplementation((...args) => {
    write(...args);
    if (!failed && args[1].endsWith('serving.json')) { failed = true; throw Object.assign(new Error('sync'), { code: 'EIO' }); }
  });
  await expect(box.enable()).rejects.toThrow('remote-setting-write-failed');
  expect(readRemoteControlServingState(box.root)).toMatchObject({ serving: false, reason: 'down' });
  expect(readRemoteSetting(box.env)).toBeNull();
});

it.each([['echo yes', true], ['echo no', false], ['echo yes; exit 1', false], [undefined, false]])(
  'says that Remote returns at login unless it starts at boot (%s)', async (answer, atBoot) => {
    const box = pairedBox();
    const bin = mkdtempSync(join(tmpdir(), 'cm-'));
    onTestFinished(() => rmSync(bin, { recursive: true, force: true }));
    const calls = join(bin, 'calls');
    if (answer) writeFileSync(join(bin, 'loginctl'), `#!/bin/sh\necho "$@" >> '${calls}'\n${answer}\n`, { mode: 0o755 });
    box.env.PATH = bin;
    const message = await box.enable();
    expect(message.includes('Remote returns at your login, not at boot: to change that, run loginctl enable-linger.')).toBe(!atBoot);
    // The setting is read once and never changed.
    if (answer) expect(readFileSync(calls, 'utf8')).toBe(`show-user ${process.getuid!()} --property=Linger --value\n`);
  });
