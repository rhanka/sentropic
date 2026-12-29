// SPDX-License-Identifier: Apache-2.0

import { constants } from 'node:fs';
import { access, lstat, readdir, readFile, readlink, realpath, stat } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import type { Probe, Root } from '../contract.js';
import { fileKey, identifyFile } from '../../transcript-file.js';
import type { Store } from './files.js';
import { children, foregroundVibe, gone, MAX_PROCESSES, processAt } from './proc-tree.js';

export const VERSION = '3.2.7';
const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const leasePath = new RegExp(`^(/.+)/active/(${UUID})\\.lock$`);

export type Owner = Store & {
  pid: number; start: string; cwd: string; nativeId: string; version: string;
  identity: string;
};
export type Discovery = Owner | Exclude<Probe['state'], 'bound'>;
export type Discover = (root: Root, signal: AbortSignal, proc?: string, path?: string) => Promise<Discovery>;

async function launcher(path: string, signal: AbortSignal): Promise<string | undefined> {
  for (const directory of path.split(delimiter).filter(isAbsolute)) {
    signal.throwIfAborted();
    const candidate = join(directory, 'vibe');
    if (await access(candidate, constants.X_OK).then(() => true, () => false)) return realpath(candidate);
  }
}

const fdLink = (path: string, fd: string) => readlink(join(path, 'fd', fd)).catch(error => {
  if (gone(error)) return '';
  throw error;
});

async function privatePipes(tui: string, server: string, signal: AbortSignal) {
  const pipes = await Promise.all(['0', '1'].map(fd => fdLink(server, fd)));
  if (pipes[0] === pipes[1] || pipes.some(pipe => !/^pipe:\[\d+\]$/.test(pipe))) return false;
  const fds = await readdir(join(tui, 'fd'));
  if (fds.length > 256) return false;
  const unmatched = new Set(pipes);
  for (const fd of fds) {
    signal.throwIfAborted();
    unmatched.delete(await fdLink(tui, fd));
    if (!unmatched.size) return true;
  }
  return false;
}

// The 3.2.7 wheel execs vibe/_bin/vibe-rs and gives it its sibling app-server script.
// Accept only a direct, private stdio server from this install holding the native flock.
export const discover: Discover = async (root, signal, proc = '/proc', path = process.env.PATH ?? '') => {
  if (process.platform !== 'linux') return 'unsupported';
  if (!Number.isSafeInteger(root.pid) || root.pid <= 1 || root.uid !== process.getuid?.()) return 'refused';
  try {
    const candidate = await foregroundVibe(root, signal, proc);
    if (typeof candidate === 'string') return candidate;
    const { process: tui, exe } = candidate;
    const sites = dirname(dirname(dirname(exe)));
    const install = dirname(dirname(dirname(sites)));
    if (await launcher(path, signal) !== join(install, 'bin', 'vibe')) return 'unsupported';
    const terminal = await fdLink(tui.path, '0');
    if (!/^\/dev\/pts\/\d+$/.test(terminal) || await fdLink(tui.path, '1') !== terminal) return 'unsupported';
    const tuiArgs = (await readFile(join(tui.path, 'cmdline'), { encoding: 'utf8', signal })).split('\0');
    if (tuiArgs.slice(1).some(arg => /^(-p|--prompt(?:-file)?(?:=|$))/.test(arg))) return 'unsupported';
    const info = join(sites, `mistral_vibe-${VERSION}.dist-info`, 'METADATA');
    const version = await readFile(info, { encoding: 'utf8', signal }).catch(() => '');
    if (!version.includes(`\nVersion: ${VERSION}\n`) || !version.includes('\nName: mistral-vibe\n')) return 'unsupported';
    const entry = join(install, 'bin', 'vibe-app-server');
    const python = await realpath(join(install, 'bin', 'python'));
    const boot = (await readFile(join(proc, 'sys/kernel/random/boot_id'), { encoding: 'utf8', signal })).trim();
    const cwd = await readlink(join(tui.path, 'cwd'));
    if (await realpath(cwd) !== cwd) return 'refused';
    const childPids = await children(tui.path, signal);
    if (childPids.length > MAX_PROCESSES) return 'ambiguous';
    const owners: Owner[] = [];
    for (const pid of childPids) {
      const server = await processAt(pid, root.uid, signal, proc);
      if (!server || server.parent !== tui.pid || await readlink(join(server.path, 'exe')) !== python) continue;
      const args = (await readFile(join(server.path, 'cmdline'), { encoding: 'utf8', signal })).split('\0').filter(Boolean);
      if (args[1] !== entry || args.includes('--multiplex') || !await privatePipes(tui.path, server.path, signal)) continue;
      const fds = await readdir(join(server.path, 'fd'));
      if (fds.length > 256) return 'ambiguous';
      for (const fd of fds) {
        signal.throwIfAborted();
        const link = join(server.path, 'fd', fd);
        const target = await fdLink(server.path, fd);
        const match = leasePath.exec(target);
        if (!match) continue;
        const lock = await identifyFile(target);
        if (!lock) continue;
        const fdInfo = await readFile(join(server.path, 'fdinfo', fd), { encoding: 'utf8', signal })
          .catch(error => { if (gone(error)) return ''; throw error; });
        if (!fdInfo.split('\n').some(line => line.startsWith('lock:') && new RegExp(
          `FLOCK\\s+ADVISORY\\s+WRITE\\s+${pid}\\s+[\\da-f]+:[\\da-f]+:${lock.ino}\\s+0\\s+EOF$`,
        ).test(line))) continue;
        const held = await stat(link);
        if (held.dev !== lock.dev || held.ino !== lock.ino) continue;
        const nativeId = match[2]!;
        const directory = join(match[1]!, 'unified', nativeId);
        const stored = await lstat(directory, { bigint: true }).catch(error => { if (gone(error)) return null; throw error; });
        if (!stored) continue;
        if (!stored.isDirectory() || Number(stored.uid) !== root.uid || (stored.mode & 0o077n) ||
          await realpath(directory) !== directory) return 'refused';
        const confirmed = await processAt(pid, root.uid, signal, proc);
        if (!confirmed || confirmed.start !== server.start || confirmed.parent !== tui.pid) return 'changed';
        owners.push({ pid: tui.pid, start: tui.start!, cwd, nativeId, version: VERSION, directory,
          storeKey: fileKey(stored), identity: JSON.stringify([boot, pid, server.start, fileKey(lock)]) });
      }
    }
    const confirmed = await foregroundVibe(root, signal, proc);
    if (typeof confirmed === 'string') return confirmed;
    if (confirmed.process.pid !== tui.pid || confirmed.process.start !== tui.start || confirmed.exe !== exe ||
      await readlink(join(tui.path, 'cwd')) !== cwd) return 'changed';
    return owners.length === 1 ? owners[0]! : owners.length ? 'ambiguous' : 'absent';
  } catch (error) {
    signal.throwIfAborted();
    return gone(error) ? 'ended' : 'refused';
  }
};
