import { lstat, opendir, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isH2AEnvelope } from '../local/h2a/envelope.js';
import { canonicalAddress, inboxDir, inboxDirRaw, localStorePaths } from '../local/h2a/runtime/local-files/paths.js';
import { identifyFile, readRange, withFile } from './transcript-file.js';

// As in h2a status-surface, missing recipient directories are empty only
// inside an initialized store. A partial scan cannot establish a count.
export async function messages(root: string, owner: string): Promise<number | undefined> {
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
    if (!owner || !(await lstat(paths.inbox)).isDirectory() || await realpath(paths.inbox) !== paths.inbox) return;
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
      const info = await lstat(dir).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (!info) continue;
      if (!info.isDirectory()) return;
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
