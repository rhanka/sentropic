// SPDX-License-Identifier: Apache-2.0

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readlink, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import type { Adapter, Probe, Root } from '../contract.js';
import { fileKey, identifyFile } from '../../transcript-file.js';
import { recordAdapter } from '../gemini/record-adapter.js';
import { digest } from '../gemini/record-input.js';
import type { RecordOwner } from '../gemini/record-owner.js';
import { foreground, gone, held, holders, procText, shared } from '../muse/proc.js';
import { projectAgy } from './records.js';

const VERSION = '1.6.4';
const DATABASE = /^conversations\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.db$/;
const isAgy = (name: string) => name === 'agy' || name === 'antigravity';
const transcript = (folder: string, id: string) =>
  join(folder, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');

/**
 * SHA-256 of each tested program and its version. Empty: agy keeps several conversations
 * loaded and holds no database at rest, so an open one does not prove which is displayed.
 */
export const programs: Readonly<Record<string, string>> = {};

const versions = new Map<string, string>();
async function programDigest(path: string, signal: AbortSignal): Promise<string> {
  const { dev, ino, size, mtimeMs, ctimeMs } = await stat(path);
  const key = [dev, ino, size, mtimeMs, ctimeMs].join(':');
  const known = versions.get(key);
  if (known) return known;
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path, { signal })) hash.update(chunk as Buffer);
  const value = hash.digest('hex');
  versions.set(key, value);
  return value;
}

/** The summary of the tool names the workspace and, for a sub-agent, the parent conversation. */
async function isMain(folder: string, id: string, cwd: string): Promise<boolean> {
  const path = join(folder, 'conversation_summaries.db');
  if (!await identifyFile(path)) return false;
  const url = pathToFileURL(path);
  // Without its two side files, a live connection would create them. Read the last checkpoint instead.
  if (!await identifyFile(path + '-wal') || !await identifyFile(path + '-shm')) url.searchParams.set('immutable', '1');
  const db = new DatabaseSync(url, { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema=OFF');
    const row = db.prepare('SELECT workspace_uris, parent_conversation_id FROM conversation_summaries WHERE conversation_id = ?')
      .get(id);
    if (!row || row.parent_conversation_id || typeof row.workspace_uris !== 'string') return false;
    const workspaces: unknown = JSON.parse(row.workspace_uris);
    return Array.isArray(workspaces) && workspaces.includes(pathToFileURL(cwd).href);
  } finally {
    db.close();
  }
}

const defaults = { proc: '/proc', folder: () => join(homedir(), '.gemini', 'antigravity-cli'), programs };

/** The one conversation database that the agy of this terminal holds open for writing. */
export async function discover(root: Root, signal: AbortSignal, ports: typeof defaults = defaults):
  Promise<{ state: 'bound'; owner: RecordOwner } | Exclude<Probe, { state: 'bound' }>> {
  if (process.platform !== 'linux') return { state: 'unsupported' };
  if (!Number.isSafeInteger(root.pid) || root.pid <= 1 || root.uid !== process.getuid?.()) return { state: 'refused' };
  const { proc } = ports;

  async function inspect(folder: string) {
    const owners = await foreground(root, isAgy, signal, proc);
    if (owners === 'changed') return { state: 'changed' } as const;
    if (owners.length !== 1) return { state: owners.length ? 'ambiguous' : 'absent' } as const;
    const [{ pid, start, executable }] = owners;
    const files = await held(proc, pid, root.uid, path => DATABASE.exec(relative(folder, path))?.[1], signal);
    if (files.length !== 1) return { state: files.length ? 'ambiguous' : 'absent' } as const;
    const cwd = await readlink(join(proc, String(pid), 'cwd'));
    if (await realpath(cwd) !== cwd) return { state: 'refused' } as const;
    const boot = (await procText(join(proc, 'sys/kernel/random/boot_id'), signal)).trim();
    return { state: 'found', pid, start, executable, cwd, boot, conversation: files[0] } as const;
  }

  try {
    const folder = await realpath(ports.folder()).catch(error => { if (gone(error)) return null; throw error; });
    if (!folder) return { state: 'absent' };
    const first = await inspect(folder);
    if (first.state !== 'found') return first;
    const { pid, start, cwd, conversation } = first;
    const { nativeId } = conversation;
    const version = ports.programs[await programDigest(join(proc, String(pid), 'exe'), signal)];
    if (version !== VERSION) return { state: 'unsupported' };
    if (shared(await holders(proc, root.uid, isAgy, signal), [pid], conversation) ||
        !await isMain(folder, nativeId, cwd)) return { state: 'refused' };
    if (JSON.stringify(await inspect(folder)) !== JSON.stringify(first)) return { state: 'changed' };
    const path = transcript(folder, nativeId);
    const file = await identifyFile(path);
    if (!file) return { state: 'absent' };
    return { state: 'bound', owner: {
      binding: { root: { ...root }, cli: 'agy', pid, start, cwd, nativeId, version },
      directory: folder, path, instance: digest(JSON.stringify(first)), fileKey: fileKey(file), hook: null,
    } };
  } catch (error) {
    signal.throwIfAborted();
    return { state: gone(error) ? 'ended' : 'refused' };
  }
}

export function createAgyNativeAdapter(ports: typeof defaults = defaults): Adapter {
  return recordAdapter({
    cli: 'agy',
    version: VERSION,
    matches: ({ binding, directory, path }) => path === transcript(directory, binding.nativeId),
    project: projectAgy,
  }, { owner: (root, _cli, signal) => discover(root, signal, ports) });
}

export const adapter: Adapter = createAgyNativeAdapter();
