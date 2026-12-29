// SPDX-License-Identifier: Apache-2.0

import { readlink, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, relative } from 'node:path';
import type { Probe, Root } from '../contract.js';
import type { FileIdentity } from '../../transcript-file.js';
import { argvOf, children, foreground, gone, held, holders, procText, shared, type Holder } from './proc.js';

const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const LOG = new RegExp(`^\\d{4}/\\d{2}/\\d{2}/(${UUID})/session\\.jsonl$`);
// The installed program carries its version in its name.
const PROGRAM = /^muse-bin-(\d[\w.-]*)$/;
export const isMuse = (name: string) => PROGRAM.test(name);

export type Owner = {
  pid: number; start: string; boot: string; cwd: string; executable: string; version: string;
  /** The process that writes the log: the private server, or Muse itself. */
  writer: string; nativeId: string; file: FileIdentity;
};
export type Discovery = { state: 'found'; owner: Owner } | Exclude<Probe, { state: 'bound' }>;

/** The Muse processes among which a second holder is looked for. */
export type Others = (signal: AbortSignal) => Promise<readonly Holder[]>;

export const sessionsFolder = () =>
  join(process.env.XDG_DATA_HOME?.trim() || join(homedir(), '.local', 'share'), 'muse', 'sessions');

function command(argv: readonly string[]): string[] {
  let at = 1;
  while (at < argv.length && argv[at] !== '--' && argv[at]!.startsWith('-')) {
    at += argv[at] === '--model' || argv[at] === '--reasoning-effort' ? 2 : 1;
  }
  return argv.slice(at);
}

async function inspect(root: Root, signal: AbortSignal, proc: string, folder: string) {
  const owners = await foreground(root, isMuse, signal, proc);
  if (owners === 'changed') return { state: 'changed' } as const;
  if (owners.length !== 1) return { state: owners.length ? 'ambiguous' : 'absent' } as const;
  const [{ pid, start, executable, ...cli }] = owners;
  const folderOf = (id: number) => readlink(join(proc, String(id), 'cwd'));
  const cwd = await folderOf(pid);
  if (await realpath(cwd) !== cwd) return { state: 'refused' } as const;

  const servers = [];
  for (const child of await children(proc, { pid, start, ...cli }, root.uid, signal)) {
    if (await readlink(join(proc, String(child.pid), 'exe')) === executable &&
        command(await argvOf(proc, child.pid, signal))[0] === 'serve') servers.push(child);
  }
  if (servers.length > 1) return { state: 'ambiguous' } as const;
  const [server] = servers;
  if (server && await folderOf(server.pid) !== cwd) return { state: 'refused' } as const;

  const idOf = (path: string) => LOG.exec(relative(folder, path))?.[1];
  const own = server ? [pid, server.pid] : [pid];
  const files = new Map((await Promise.all(own.map(id => held(proc, id, root.uid, idOf, signal))))
    .flat().map(item => [item.file.path, item] as const));
  if (files.size !== 1) return { state: files.size ? 'ambiguous' : 'absent' } as const;
  const [conversation] = files.values();
  // Without a private server, only an explicit identifier proves the interactive conversation.
  const [verb, id] = command(await argvOf(proc, pid, signal));
  if (!server && (verb !== 'resume' || id?.toLowerCase() !== conversation!.nativeId)) return { state: 'refused' } as const;
  const boot = (await procText(join(proc, 'sys/kernel/random/boot_id'), signal)).trim();
  const writer = server ?? { pid, start };
  const owner: Owner = { pid, start, boot, cwd, executable, version: PROGRAM.exec(executable.split('/').at(-1)!)![1]!,
    writer: `${writer.pid}:${writer.start}`, ...conversation! };
  return { state: 'found', owner, own } as const;
}

/**
 * The one conversation log that the Muse of this terminal holds open for writing. The process, its files and
 * its start are read each time. `others`: null when this probe has already looked for a second holder.
 */
export async function discover(root: Root, signal: AbortSignal, others?: Others | null, proc = '/proc',
  sessions = sessionsFolder()): Promise<Discovery> {
  if (process.platform !== 'linux') return { state: 'unsupported' };
  if (!Number.isSafeInteger(root.pid) || root.pid <= 1 || root.uid !== process.getuid?.()) return { state: 'refused' };
  try {
    const folder = await realpath(sessions).catch(error => { if (gone(error)) return null; throw error; });
    if (!folder) return { state: 'absent' };
    const first = await inspect(root, signal, proc, folder);
    if (first.state !== 'found') return first;
    const all = others === null ? [] : await (others ? others(signal) : holders(proc, root.uid, isMuse, signal));
    if (shared(all, first.own, first.owner)) return { state: 'refused' };
    const second = await inspect(root, signal, proc, folder);
    return JSON.stringify(first) === JSON.stringify(second) ? { state: 'found', owner: first.owner } : { state: 'changed' };
  } catch (error) {
    signal.throwIfAborted();
    return { state: gone(error) ? 'ended' : 'refused' };
  }
}
