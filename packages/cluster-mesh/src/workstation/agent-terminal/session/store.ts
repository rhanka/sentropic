// SPDX-License-Identifier: Apache-2.0
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, ftruncateSync, lstatSync, mkdirSync, openSync, readdirSync,
  readFileSync, realpathSync, unlinkSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { syncDirectory } from '../../shared/durable.js';
import { LockTimeoutError, withLock } from '../../shared/locks.js';
import { loopBudget, loopLimits, type LoopBudget } from '../repeat/budget.js';
import type { Session, SessionRecord, SessionRow, SessionStore, Work } from '../types.js';
import { Conversation, HOUR } from './conversation.js';
import { masked } from './mask.js';

const RECORD_LIMIT = 2 ** 21, SESSION_LIMIT = 2 ** 26, LISTED = 50;

export interface SessionStoreOptions {
  /** Repository root. */
  folder: string;
  env?: NodeJS.ProcessEnv;
}

/** `~/.local/state/sentropic/stp/sessions/<folder>/`, private to the owner. */
export function sessionDirectory(folder: string, env: NodeJS.ProcessEnv): string {
  const base = env.XDG_STATE_HOME;
  let dir = base && isAbsolute(base) ? base : join(env.HOME || homedir(), '.local', 'state');
  for (const name of ['sentropic', 'stp', 'sessions', createHash('sha256').update(folder).digest('hex').slice(0, 32)]) {
    dir = join(dir, name);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || stat.uid !== process.getuid?.() || stat.mode & (name === 'sentropic' ? 0o002 : 0o077))
      throw new Error(`Unsafe session folder: ${dir}`);
  }
  return dir;
}

/** Reads the complete lines. `size` is where a new line can start: a line cut by a crash is left out. */
function read(fd: number): { conversation: Conversation; size: number } {
  const stat = fstatSync(fd);
  if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || stat.mode & 0o077)
    throw new Error('Unsafe session file');
  if (stat.size > SESSION_LIMIT) throw new Error('This session is too large to open');
  const bytes = readFileSync(fd), conversation = new Conversation();
  let size = 0, line = 0;
  for (let end = bytes.indexOf(10); end >= 0; end = bytes.indexOf(10, size)) {
    line += 1;
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(size, end));
      conversation.apply(JSON.parse(text) as SessionRecord);
    } catch { throw new Error(`This session is damaged at line ${line}; its file was not changed`); }
    size = end + 1;
  }
  return { conversation, size };
}

function lockedByLiveProcess(lock: string): boolean {
  try {
    process.kill((JSON.parse(readFileSync(lock, 'utf8')) as { pid: number }).pid, 0);
    return true;
  } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

export function createSessionStore(options: SessionStoreOptions): SessionStore {
  const folder = realpathSync(options.folder);
  const dir = sessionDirectory(folder, options.env ?? process.env);

  /** Takes the lock and gives the function that releases it. A lock left by a dead process is taken over. */
  function hold(path: string, busy: string): Promise<() => Promise<void>> {
    return new Promise((resolve, reject) => {
      const done = withLock(path + '.lock', () => new Promise<void>(release => resolve(async () => {
        release();
        await done;
      })), { timeoutMs: 500, pollMs: 50 });
      done.catch(error => reject(error instanceof LockTimeoutError
        ? new Error(busy) : error));
    });
  }

  /** What the other conductors of this folder did: a new conversation gives no new allowance. */
  function workOfOthers(id: string): readonly Work[] {
    return readdirSync(dir).filter(name => name.endsWith('.jsonl') && name !== id + '.jsonl').flatMap(name => {
      let fd = -1;
      try {
        if (lstatSync(join(dir, name)).mtimeMs < Date.now() - HOUR) return [];
        const { conversation } = read(fd = openSync(join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK));
        return conversation.conductor ? conversation.work : [];
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw new Error(`The budget of this hour is not known: ${join(dir, name)}: ${(error as Error).message}. A conductor starts again one hour after the last change of this file`, { cause: error });
      } finally { if (fd >= 0) closeSync(fd); }
    });
  }

  async function open(wanted?: string, conductor = false): Promise<Session> {
    const id = wanted ?? `${new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-')}-${randomBytes(3).toString('hex')}`;
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Error('Invalid session name');
    const path = join(dir, id + '.jsonl');
    // One at a time: a conductor counts what the others did when it starts, not after.
    const alone = conductor ? await hold(join(dir, 'conductor'), 'Another conductor works in this folder: only one at a time') : null;
    let own: (() => Promise<void>) | null = null, fd = -1;
    const release = async (): Promise<void> => { await own?.(); await alone?.(); };
    try {
      own = await hold(path, `Session ${id} is open in another stp`);
      const flags = constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK;
      try { fd = openSync(path, wanted ? flags : flags | constants.O_CREAT | constants.O_EXCL, 0o600); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`No session ${id} in this folder`);
        throw error;
      }
      const { conversation, size: start } = read(fd);
      if (wanted && conversation.conductor !== conductor)
        throw new Error(`Session ${id} is ${conductor ? 'not ' : ''}one of a conductor: start stp with${conductor ? 'out' : ''} --conductor`);
      let size = start, broken = false, closed = false;
      if (fstatSync(fd).size > size) ftruncateSync(fd, size);
      if (!wanted) syncDirectory(dir);

      const append = async (record: SessionRecord) => {
        if (record.type === 'compact') record = { ...record, covered: conversation.covered(record.covered) };
        if (closed || broken) throw new Error(closed ? 'The session is closed' : 'The session file cannot be written');
        const line = Buffer.from(JSON.stringify({ at: new Date().toISOString(), ...record }, (key, value) =>
          typeof value === 'string' && key !== 'signature' ? masked(value) : value) + '\n');
        if (line.length > RECORD_LIMIT || size + line.length > SESSION_LIMIT)
          throw new Error('The session file is full: start a new session');
        try {
          for (let sent = 0; sent < line.length;) sent += writeSync(fd, line, sent);
          // Flush before effects, before returning results, and before acknowledging a switch or turn end.
          if (['schedule', 'tick', 'intent', 'outcome', 'switch', 'end', 'address', 'received', 'displayed', 'handled', 'send-intent', 'send-cancelled', 'sent'].includes(record.type)
            || (record.type === 'prompt' && record.origin?.from === 'messages')) fsyncSync(fd);
        } catch (error) {
          broken = true;
          throw new Error('The session file cannot be written', { cause: error });
        }
        size += line.length;
        conversation.apply(JSON.parse(line.toString('utf8')) as SessionRecord);
      };
      const unknownEffects = conversation.unknown();
      let budget: LoopBudget | undefined;
      if (!wanted) await append({ type: 'open', id, folder, ...(conductor && { conductor }) });
      else if (conversation.open) await append({ type: 'end', status: 'stopped', cause: 'stp stopped during it.' });
      return {
        id, folder, unknownEffects, append,
        get schedule() { return conversation.schedule; },
        get loopBudget() { return budget ??= loopBudget(dir, loopLimits(options.env ?? process.env)); },
        mail: () => conversation.mail.state(),
        exchanges: () => [...conversation.exchanges],
        work: () => [...conversation.work, ...(conductor ? workOfOthers(id) : [])].filter(({ at }) => at > Date.now() - HOUR),
        addresses: () => [...conversation.addresses],
        history: () => conversation.history(),
        lastModel: () => conversation.model,
        turnCount: () => conversation.turns,
        lastSkippedTurn: () => conversation.lastSkippedTurn,
        async close() {
          if (closed) return;
          closed = true;
          closeSync(fd);
          if (!conversation.schedule && !conversation.turns && !conversation.model && !conversation.addresses.length && !conversation.exchanges.length && !conversation.mail.state().received.size) unlinkSync(path);
          await release();
        },
      };
    } catch (error) {
      if (fd >= 0) closeSync(fd);
      await release();
      throw error;
    }
  }

  async function list(): Promise<SessionRow[]> {
    const files = readdirSync(dir).filter(name => name.endsWith('.jsonl')).flatMap(name => {
      const stat = lstatSync(join(dir, name), { throwIfNoEntry: false });
      return stat?.isFile() ? [{ id: name.slice(0, -6), path: join(dir, name), time: stat.mtime }] : [];
    })
      .sort((a, b) => b.time.getTime() - a.time.getTime()).slice(0, LISTED);
    return files.flatMap(({ id, path, time }): SessionRow[] => {
      const row = { id, folder, updatedAt: time.toISOString(), busy: lockedByLiveProcess(path + '.lock') };
      let fd = -1;
      try {
        const { turns, ownerMessages, title, model, conductor, addresses, exchanges, mail, schedule } = read(fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)).conversation;
        return schedule || turns || model || addresses.length || exchanges.length || mail.state().received.size
          ? [{ ...row, turns, hasOwnerMessage: ownerMessages > 0, title: title || '(no words of the owner yet)', model, conductor }] : [];
      } catch (error) { return [{ ...row, turns: 0, hasOwnerMessage: false, title: `(${(error as Error).message})`, model: null, conductor: false }]; }
      finally { if (fd >= 0) closeSync(fd); }
    });
  }

  return { open, list };
}
