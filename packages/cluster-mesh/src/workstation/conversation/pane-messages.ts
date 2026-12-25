import { PANE_SAMPLE_MS } from './pane.js';
import { lstat, opendir, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isH2AEnvelope } from '../local/h2a/envelope.js';
import { canonicalAddress, inboxDir, inboxDirRaw, localStorePaths } from '../local/h2a/runtime/local-files/paths.js';
import { identifyFile, readRange, withFile } from './transcript-file.js';

async function stamp(path: string, directory = false) {
  const info = await lstat(path, { bigint: true }).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (directory && info && !info.isDirectory()) throw new Error('invalid inbox');
  return info ? [info.dev, info.ino, info.mtimeNs, info.ctimeNs].join(':') : 'missing';
}

async function unchanged(stamps: Map<string, string>) {
  for (const [path, value] of stamps) if (await stamp(path) !== value) return false;
  return true;
}

// As in h2a status-surface, missing recipient directories are empty only
// inside an initialized store. A partial scan cannot establish a count.
export async function messages(root: string, owner: string, stamps = new Map<string, string>()): Promise<number | undefined> {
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
    for (const path of [paths.inbox, paths.registry, paths.subagents, paths.subagentAudit]) {
      stamps.set(path, await stamp(path));
    }
    if (!owner || !(await lstat(paths.inbox)).isDirectory() || await realpath(paths.inbox) !== paths.inbox) return;
    if (!(await lstat(paths.registry)).isDirectory() || await realpath(paths.registry) !== paths.registry) return;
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
    for (const [dir, recipient] of dirs) {
      if (--entries < 0 || performance.now() >= deadline) return;
      const version = await stamp(dir, true);
      stamps.set(dir, version);
      if (version === 'missing') continue;
      // Bound concurrent file handles while allowing independent reads to overlap.
      const batch: string[] = [];
      const flush = async () => {
        for (const text of await Promise.all(batch.splice(0).map(read))) {
          const value: unknown = JSON.parse(text);
          if (!isH2AEnvelope(value) || !value.id) throw new Error('invalid envelope');
          seen.add(JSON.stringify([recipient, value.id]));
        }
      };
      for await (const entry of await opendir(dir)) {
        if (--entries < 0 || performance.now() >= deadline) return;
        if (!entry.name.endsWith('.json')) continue;
        batch.push(join(dir, entry.name));
        if (batch.length === 4) await flush();
      }
      if (batch.length) await flush();
    }
    if (performance.now() < deadline && await unchanged(stamps)) return seen.size;
  } catch { return; }
}

export class MessageCounter {
  private next = -Infinity;
  private cached?: { owner: string; value: number; stamps: Map<string, string> };

  constructor(private readonly now = () => performance.now()) {}

  async sample(root: string, owner: string | undefined, scan = messages) {
    if (owner !== this.cached?.owner) this.cached = undefined;
    const now = this.now();
    if (!owner || now < this.next) return this.cached?.value;
    this.next = now + PANE_SAMPLE_MS;
    try {
      if (this.cached && await unchanged(this.cached.stamps)) return this.cached.value;
      const stamps = new Map<string, string>();
      const value = await scan(root, owner, stamps);
      this.cached = value === undefined ? undefined : { owner, value, stamps };
      return value;
    } catch { this.cached = undefined; return; }
  }
}
