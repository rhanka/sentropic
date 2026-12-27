import { randomUUID } from 'node:crypto';
import {
  closeSync, constants, fchmodSync, fstatSync, lstatSync, openSync, readdirSync,
  rmdirSync, statSync, statfsSync, type BigIntStats,
} from 'node:fs';
import { mkdir, rmdir, stat, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import type { Binding } from './adapters/contract.js';
import type { ClaudeSource } from './claude-session.js';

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
/** The same source must pass the revision's read gate and its withdrawal-pinned
 * enqueue gate. Null is reserved for discovery and content-free capabilities. */
export type CaptureSource = (ClaudeSource & { readonly cached?: true }) | Binding;
export type Handoff = (dispatch: Dispatch, source: CaptureSource | null) => Promise<void>;

export const WITHDRAWAL_PENDING =
  'The withdrawal is in force. Only confirmation from a pending sender is missing. Retry the command to confirm.';

// The owner write bit is a one-way cancellation flag. Clearing it needs no
// extra space on a full tmpfs and leaves the registration until send returns.
function currentPin(pin: string): boolean {
  try {
    const info = lstatSync(pin);
    return info.isDirectory() && info.uid === process.getuid!() && (info.mode & 0o200) !== 0;
  } catch { return false; }
}

/** Publish BEFORE opening any authorization files. Keep the pin until the
 * synchronous socket call returns. The sender's only synchronous filesystem
 * check is on its own registration in the verified memory filesystem. */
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
      if (!state.cancelled) await run(() => !state.cancelled && currentPin(pin));
    } finally {
      state.cancelled = true;
      await rmdir(pin);
    }
  } finally {
    local.delete(pin);
  }
}

/** A PID that cannot be probed might still be alive. Only ESRCH proves death
 * in the shared PID namespace. Never follow a replacement symlink. */
function cancelRemote(pin: string, pid?: string, checkOnly = false): 'gone' | 'live' | 'unknown' {
  const info = lstatSync(pin, { throwIfNoEntry: false });
  if (!info?.isDirectory() || info.uid !== process.getuid!()) return 'gone';
  let live = false;
  // Never pass an invalid PID (especially zero or a process group) to kill.
  if (pid && /^[1-9][0-9]*$/.test(pid) && Number(pid) <= 0x7fffffff) {
    try {
      process.kill(Number(pid), 0);
      live = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
        if (!checkOnly) rmdirSync(pin);
        return 'gone';
      }
    }
  }
  if (checkOnly) return live ? 'live' : 'unknown';
  const fd = openSync(pin, constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    if (fstatSync(fd).uid === process.getuid!()) fchmodSync(fd, 0o500);
  } finally { closeSync(fd); }
  return live ? 'live' : 'unknown';
}

/** Cancel before publication, then catch readers racing publication. Only
 * confirmation can wait. A stop must continue even on a failed scan. */
export function drainHandoffs(directory: string, confirmation: 'wait' | 'immediate' | 'check' = 'wait'): boolean {
  if (process.platform !== 'linux') return true;
  try {
    if (statfsSync(memory).type !== tmpfs) return true;
    return cancelAndCheck(directory, confirmation === 'wait', confirmation === 'check');
  } catch { return false; }
}

function cancelAndCheck(directory: string, mayWait: boolean, checkOnly: boolean): boolean {
  const id = key(statSync(directory, { bigint: true }));
  const pending: string[] = [];
  let complete = true;
  for (const name of readdirSync(memory)) {
    if (!name.startsWith(prefix())) continue;
    const [shares, runner, pid] = name.slice(prefix().length).split('.');
    if (shares !== id && runner !== id) continue;
    const pin = join(memory, name);
    const state = local.get(pin);
    if (state) {
      if (checkOnly) return false;
      state.cancelled = true;
      // An immediate stop reports outstanding senders, even on this event
      // loop. Cancellation alone does not mean the handoff has returned.
      if (!mayWait) complete = false;
      continue;
    }
    try {
      const status = cancelRemote(pin, pid, checkOnly);
      if (status === 'live') pending.push(pin);
      if (status === 'unknown') complete = false;
    } catch (error) {
      // A completed sender can remove its registration during the scan.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') complete = false;
    }
  }
  if (!pending.length) return complete;
  // An unprobeable registration can persist indefinitely. It is cancelled,
  // never acknowledged, and costs no polling delay on this or later denies.
  if (!complete || !mayWait) return false;
  const deadline = performance.now() + 250;
  const wait = new Int32Array(new SharedArrayBuffer(4));
  while (pending.some(pin => lstatSync(pin, { throwIfNoEntry: false }))) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) return false;
    Atomics.wait(wait, 0, 0, Math.min(2, remaining));
  }
  return true;
}
