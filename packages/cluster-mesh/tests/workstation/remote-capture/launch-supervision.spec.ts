// SPDX-License-Identifier: Apache-2.0

import { lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { captureVersions } from '../../../src/workstation/local/h2a/runtime/remote-agent/launch-context.js';
import { launchRemoteCapture } from '../../../src/workstation/local/h2a/runtime/remote-agent/capture-launcher.js';
import { atomicJson, launchKey, privateJson, sha256 } from '../../../src/workstation/local/h2a/runtime/remote-agent/launch-install.js';
import { spawnCapture } from '../../../src/workstation/local/h2a/runtime/remote-agent/launch-process.js';
import { launchFixture } from './launch-fixture.js';

const proc = vi.hoisted(() => ({ foreground: true }));
vi.mock('../../../src/workstation/local/h2a/runtime/remote-agent/launch-process.js', async importOriginal => ({
  ...await importOriginal<object>(),
  bootId: async () => 'c6aa5039-ec55-426f-bfae-48c442994935',
  processStamp: async () => ({ uid: process.getuid!(), start: '10', tty: 1, state: proc.foreground ? 'S' : 'T',
    group: 1, foreground: 1 }),
  executableMatches: async () => true,
  descends: async (pid: number) => pid !== 91524,
}));

const fixtures: Awaited<ReturnType<typeof launchFixture>>[] = [];
const fixture = async (tool: keyof typeof captureVersions) => {
  const box = await launchFixture(tool);
  fixtures.push(box);
  return box;
};
afterEach(async () => {
  await Promise.all(fixtures.splice(0).map(box => box.dispose()));
  proc.foreground = true;
});

it.each(Object.keys(captureVersions) as (keyof typeof captureVersions)[])(
  '%s is unavailable without trusted activation and never spawns or stages', async tool => {
    const box = await fixture(tool);
    delete box.context.activation;
    expect(await launchRemoteCapture(box.context, [tool])).toEqual({ status: 'unavailable', tool });
    expect(box.spawn).not.toHaveBeenCalled();
    expect(await readdir(box.directory)).toEqual([]);
  });

it('dispatches the native argv, preserves status, and retires the staged tree', async () => {
  const box = await fixture('gemini');
  await expect(launchRemoteCapture(box.context, ['gemini', '--other'])).rejects.toThrow('Usage');
  await box.start(['literal; arg', '$HOME', '--']);
  const [file, args, options] = box.spawn.mock.calls[0]!;
  expect(file).toBe(box.activation.executable.path);
  expect(args).toEqual(['literal; arg', '$HOME', '--']);
  expect(options).toMatchObject({ cwd: box.directory, shell: false, stdio: 'inherit',
    env: { HOME: '/fixture-home', PATH: '/fixture-bin' } });
  expect(box.context.env?.SENTROPIC_CAPTURE_SOCKET).toBeUndefined();
  const registration = join(box.directory, launchKey(box.target));
  expect((await lstat(join(registration, 'receipt'))).mode & 0o777).toBe(0o600);
  expect(await privateJson(join(registration, 'receipt'))).toMatchObject({ complete: true, activeLaunches: 1 });
  const overlay = box.activation.overlay.mock.calls[0]![0];
  expect(await readFile(overlay.hookConfig!, 'utf8')).toContain(overlay.entry);
  expect(await lstat(join(overlay.directory, 'common/send.mjs'))).toBeDefined();
  await expect(launchRemoteCapture(box.context, ['gemini'])).rejects.toThrow('already active');
  expect(await box.exit(17)).toEqual({ status: 'exited', tool: 'gemini', code: 17, signal: null });
  expect(await readdir(box.directory)).toEqual([]);
});

it('refuses mismatched assets and reconciles an interrupted receipt after owner death', async () => {
  const box = await fixture('agy');
  const digest = box.activation.assetDigest;
  box.activation.assetDigest = '0'.repeat(64);
  await expect(launchRemoteCapture(box.context, ['agy'])).rejects.toThrow('asset digest');
  expect(box.spawn).not.toHaveBeenCalled();
  box.activation.assetDigest = digest;
  const dir = join(box.directory, launchKey(box.target));
  await mkdir(dir, { mode: 0o700 });
  await atomicJson(join(dir, 'receipt'), { owner: { pid: process.pid, uid: process.getuid!(), start: '9',
    bootId: 'c6aa5039-ec55-426f-bfae-48c442994935' }, hashes: [], complete: false });
  await box.start();
  expect((await box.exit())?.status).toBe('exited');
});

it('reports edited overlay drift and preserves the changed file', async () => {
  const box = await fixture('muse');
  await box.start();
  const { hookConfig } = box.activation.overlay.mock.calls[0]![0];
  await writeFile(hookConfig!, 'changed');
  expect(await box.exit(12)).toMatchObject({ status: 'exited', code: 12, cleanupError: 'Capture overlay drift' });
  expect(await readFile(hookConfig!, 'utf8')).toBe('changed');
});

it('takes a challenged witness from the packaged observer in a fake process', async () => {
  const box = await fixture('opencode');
  box.state.main = { id: 'ses_fixture', cwd: box.directory, main: true };
  await box.start();
  const env = box.spawn.mock.calls[0]![2].env;
  const staged = box.activation.overlay.mock.calls[0]![0].directory;
  const entry = join(staged, 'common/send.mjs');
  const source = 'const { send } = await import(process.argv[1]); await send("opencode", () => JSON.parse(process.argv[2]));';
  box.state.peer = box.child;
  try {
    const child = spawnCapture(process.execPath, ['--input-type=module', '-e', source, entry,
      JSON.stringify({ session: 'ses_fixture', directory: box.directory })], { env, stdio: 'inherit' });
    expect(await child.done).toEqual({ code: 0, signal: null });
  } finally { box.state.peer = process.pid; }
  expect(await box.selection()).toMatchObject({ lease: { binding: { nativeId: 'ses_fixture' } } });
});

it('waits for the native spawn of a fake child and returns its exit status', async () => {
  const box = await fixture('gemini');
  const node = await realpath(process.execPath);
  box.activation.executable.path = node;
  box.activation.executable.digest = sha256(await readFile(node));
  delete box.context.spawn;
  const fake = "process.exit(process.argv[1] === 'a b' && process.env.SENTROPIC_CAPTURE_SOCKET ? 23 : 1)";
  expect(await launchRemoteCapture(box.context, ['gemini', '--', '-e', fake, 'a b']))
    .toMatchObject({ status: 'exited', code: 23 });
  expect(await readdir(box.directory)).toEqual([]);
});

it('checks both peer identities and rejects a sibling, replay, and suspended child', async () => {
  const box = await fixture('opencode');
  box.state.main = { id: 'ses_first', cwd: box.directory, main: true };
  await box.start();
  const event = { session: 'ses_first', directory: box.directory };
  await box.witness(event, { peer: 91524 });
  await box.witness(event, { stale: true });
  await box.witness(event, { duplicate: true });
  await box.witness({ ...event, oversized: 'x'.repeat(65536) });
  expect(await box.selection()).toBeNull();
  await box.witness(event);
  expect(await box.selection()).toMatchObject({ tool: 'opencode' });
  box.state.peer = 91524;
  expect(await box.selection()).toBeNull();
  box.state.peer = process.pid;
  proc.foreground = false;
  expect(await box.selection()).toBeNull();
  proc.foreground = true;
  expect(await box.selection()).toBeNull();
  expect(await box.exit()).toMatchObject({ status: 'exited' });
});
