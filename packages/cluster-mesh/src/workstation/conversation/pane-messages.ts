import { watch, type FSWatcher } from 'node:fs';
import { lstat, opendir, realpath } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { isH2AEnvelope } from '../local/h2a/envelope.js';
import { canonicalAddress, inboxDir, inboxDirRaw, localStorePaths } from '../local/h2a/runtime/local-files/paths.js';
import { identifyFile, readRange, withFile } from './transcript-file.js';

// As in h2a status-surface, missing recipient directories are empty only
// inside an initialized store. A partial scan cannot establish a count.
export async function messages(root: string, owner: string, counter?: MessageCounter): Promise<number | undefined> {
  const paths = localStorePaths(root);
  const recipients = new Set([owner]);
  const seen = new Set<string>();
  let bytes = 8 * 1024 * 1024;
  const deadline = performance.now() + 400;
  let entries = 4096;
  async function read(path: string) {
    const file = await identifyFile(path);
    if (!file) throw new Error('missing entry');
    const text = await withFile(file, async (handle, size) => {
      bytes -= size;
      if (bytes < 0) throw new Error('scan limit');
      return (await readRange(handle, 0, size)).toString('utf8');
    });
    if (text === null) throw new Error('changed entry');
    return text;
  }
  try {
    counter?.observe(root, new Set([paths.inbox, paths.registry]));
    if (!owner || !(await lstat(paths.inbox)).isDirectory() || await realpath(paths.inbox) !== paths.inbox) return;
    if (!(await lstat(paths.registry)).isDirectory() || await realpath(paths.registry) !== paths.registry) return;
    counter?.observe(paths.registry, new Set([paths.subagents, paths.subagentAudit]));
    for (const line of (await read(paths.subagents)).split('\n')) {
      if (!line.trim()) continue;
      const { id, name, parentInstance, createdAt } = JSON.parse(line);
      if (typeof parentInstance !== 'string' || !parentInstance || typeof name !== 'string' || !name ||
          name.includes('~') || id !== parentInstance + '~' + name || typeof createdAt !== 'string' ||
          !Number.isFinite(Date.parse(createdAt))) return;
      if (canonicalAddress(parentInstance) === canonicalAddress(owner)) recipients.add(id);
    }
    for (const line of (await read(paths.subagentAudit)).split('\n')) {
      if (!line.trim()) continue;
      const { type, subagent, at, envelopeId, mailbox } = JSON.parse(line);
      if (!['registered', 'revoked', 'routed'].includes(type) || typeof subagent !== 'string' ||
          typeof at !== 'string' || !Number.isFinite(Date.parse(at)) ||
          ((type === 'routed' || envelopeId !== undefined) && typeof envelopeId !== 'string') ||
          ((type === 'routed' || mailbox !== undefined) && !['inbox', 'outbox'].includes(mailbox))) return;
    }
    const dirs = new Map<string, string>();
    for (const recipient of recipients) {
      for (const dir of [inboxDir(paths, recipient), inboxDirRaw(paths, recipient)]) {
        const canonical = canonicalAddress(recipient);
        if (dirname(dir) !== paths.inbox || (dirs.has(dir) && dirs.get(dir) !== canonical)) return;
        dirs.set(dir, canonical);
      }
    }
    counter?.observe(paths.inbox, dirs);
    for (const [dir, recipient] of dirs) {
      if (--entries < 0 || performance.now() >= deadline) return;
      const info = await lstat(dir).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (!info) continue;
      if (!info.isDirectory()) return;
      counter?.observe(dir);
      for await (const entry of await opendir(dir)) {
        if (--entries < 0 || performance.now() >= deadline) return;
        if (!entry.name.endsWith('.json')) continue;
        const value: unknown = JSON.parse(await read(join(dir, entry.name)));
        if (!isH2AEnvelope(value) || !value.id) return;
        seen.add(JSON.stringify([recipient, value.id]));
      }
    }
    if (performance.now() < deadline && (await lstat(paths.inbox)).isDirectory()) return seen.size;
  } catch { return; }
}

/** Watch directory membership and in-place writes, including raw aliases and children.
 * Arm before reading so a concurrent edit invalidates the entire scan. */
export class MessageCounter {
  private watchers = new Set<FSWatcher>();
  private next = -Infinity;
  private owner?: string;
  private value?: number;
  private stopped = false;
  dirty = true;

  constructor(private readonly now = () => performance.now()) {}

  private invalidate() {
    this.dirty = true;
    this.value = undefined;
    for (const watcher of this.watchers) watcher.close();
    this.watchers.clear();
  }

  close() {
    this.stopped = true;
    this.invalidate();
  }

  observe(path: string, children?: { has(path: string): boolean }) {
    if (this.dirty || this.stopped) throw new Error('Invalidated scan');
    try {
      const watcher = watch(path, { persistent: false }, (_, name) => {
        if (children && name && !children.has(join(path, name)) && name !== basename(path)) return;
        if (this.watchers.has(watcher)) this.invalidate();
      });
      this.watchers.add(watcher);
      watcher.on('error', () => { if (this.watchers.has(watcher)) this.invalidate(); });
    } catch (error) {
      this.invalidate();
      throw error;
    }
  }

  async sample(owner: string, read: () => Promise<number | undefined>) {
    if (owner !== this.owner) this.invalidate();
    if (this.stopped || !this.dirty) return this.value;
    const now = this.now();
    if (now < this.next) return;
    this.owner = owner;
    this.next = now + 30000;
    this.dirty = false;
    const value = await read();
    if (!this.watchers.size) this.dirty = true;
    if (!this.dirty) this.value = value;
    return this.value;
  }
}
