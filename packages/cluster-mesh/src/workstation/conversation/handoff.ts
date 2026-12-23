import { randomUUID } from 'node:crypto';
import { lstatSync, readdirSync, statSync, type BigIntStats } from 'node:fs';
import { mkdir, rmdir, stat, statfs } from 'node:fs/promises';
import { join } from 'node:path';

/** The sender and local control verbs run under the same account on the same
 * Linux workstation. No transcript, name, path or credentials go into a pin.
 * Identify directories by inode so a second spelling cannot bypass the wait. */
const memory = '/dev/shm';
const tmpfs = 0x01021994;
const local = new Map<string, { cancelled: boolean }>();
const key = (dir: BigIntStats) => `${dir.dev}-${dir.ino}`;
const prefix = () => `.sentropic-sx-${process.getuid!()}.`;

export type Current = () => boolean;
export type Dispatch = (current: Current) => void;
export type Handoff = (dispatch: Dispatch) => Promise<void>;

/** Publish BEFORE opening any authorization files. Keep the pin until the
 * synchronous socket call returns. Readers never wait on one another, acquire
 * a writer lock, write on disk, or run synchronous filesystem operations. */
export async function withHandoff(
  store: string, root: string, run: (current: Current) => Promise<void>,
): Promise<void> {
  if (process.platform !== 'linux') return;
  const [fs, shares, runner] = await Promise.all([
    statfs(memory), stat(store, { bigint: true }), stat(root, { bigint: true }),
  ]);
  if (fs.type !== tmpfs || !shares.isDirectory() || !runner.isDirectory()) return;
  const pin = join(memory, `${prefix()}${key(shares)}.${key(runner)}.${process.pid}.${randomUUID()}`);
  const state = { cancelled: false };
  // Register locally first. A synchronous writer must never wait for the
  // completion of a mkdir callback on its own event loop.
  local.set(pin, state);
  try {
    await mkdir(pin, { mode: 0o700 });
    try {
      if (!state.cancelled) await run(() => !state.cancelled);
    } finally {
      state.cancelled = true;
      await rmdir(pin);
    }
  } finally {
    local.delete(pin);
  }
}

/** Writers call after publishing a deny and before reporting success.
 * Any reader absent from this snapshot has finished or will read the deny.
 * Cancel reentrant/local readers immediately. Only a different process or
 * thread can make the writer wait. A timeout NEVER retires a live pin. */
export function drainHandoffs(directory: string): void {
  if (process.platform !== 'linux') return;
  const id = key(statSync(directory, { bigint: true }));
  const pending: string[] = [];
  for (const name of readdirSync(memory)) {
    if (!name.startsWith(prefix())) continue;
    const [shares, runner, pid] = name.slice(prefix().length).split('.');
    if (shares !== id && runner !== id) continue;
    const pin = join(memory, name);
    const state = local.get(pin);
    if (state) {
      state.cancelled = true;
      continue;
    }
    if (lstatSync(pin, { throwIfNoEntry: false })?.uid !== process.getuid!()) continue;
    // A crashed process cannot dispatch. Never infer death from age.
    try { process.kill(Number(pid), 0); } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ESRCH') continue;
      throw err;
    }
    pending.push(pin);
  }
  if (!pending.length) return;
  const deadline = performance.now() + 250;
  const wait = new Int32Array(new SharedArrayBuffer(4));
  while (pending.some(pin => lstatSync(pin, { throwIfNoEntry: false }))) {
    if (performance.now() >= deadline) throw new Error('conversation handoff unconfirmed');
    Atomics.wait(wait, 0, 0, 2);
  }
}
