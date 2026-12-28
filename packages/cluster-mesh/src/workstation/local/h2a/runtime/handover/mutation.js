import fs from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { privateDirectory, readState, publishState, replaceState } from './state.js';

const lockOwnership = new AsyncLocalStorage();
const execution = new AsyncLocalStorage();
const requestLockBudget = new AsyncLocalStorage();
export const withRequestLockBudget = (budget, fn) => requestLockBudget.run(budget, fn);
export const currentRequestLockBudget = () => requestLockBudget.getStore();
const localQueues = new Map();
const attachmentWrites = new Set();

// The watchdog cannot query this isolate during a freeze. Publish only the
// granted writer flock, never a queued waiter or the separate presence lock.
const holderWatches = new Map();
export function watchMutationHolder(root) {
  const path = join(writerDirectory(root), '.mutation.lock');
  // Atomic acquisition time in the first eight bytes, then a bounded ASCII label.
  const holder = new SharedArrayBuffer(8 + 64);
  holderWatches.set(path, holder);
  return { holder, stop() { if (holderWatches.get(path) === holder) holderWatches.delete(path); } };
}

function publishHolder(path, label) {
  const holder = holderWatches.get(path);
  if (!holder) return;
  const time = new BigInt64Array(holder, 0, 1);
  Atomics.store(time, 0, 0n);
  if (label === null) return;
  const bytes = Buffer.from(holder, 8);
  bytes.fill(0);
  if (typeof label === 'string' && /^[a-zA-Z0-9_.:-]{1,64}$/.test(label)) bytes.write(label);
  Atomics.store(time, 0, BigInt(Date.now()));
}

export function describeMutationHolder(holder) {
  const time = new BigInt64Array(holder, 0, 1);
  const acquired = Atomics.load(time, 0);
  const label = Buffer.from(holder, 8).toString().split('\0')[0];
  if (!acquired || acquired !== Atomics.load(time, 0)) return 'holder unknown';
  const age = Math.max(0, Date.now() - Number(acquired));
  return `holder pid=${process.pid} acquiredAt=${acquired}${label ? ' label=' + label : ''} ageMs=${age}`;
}

// #917 RC-2 item 4: a sync flock wait entered while an async turn is queued
// on this process can self-deadlock (the async holder's flock child cannot
// release until this loop runs). Warn, throttled per lock path, instead of
// freezing silently. Diagnostic only — the wait proceeds as before.
const syncWaitWarnings = new Map();
function warnSyncWaitBehindAsyncTurn(lockFile, path) {
  const now = performance.now();
  const last = syncWaitWarnings.get(path);
  if (last !== undefined && now - last < 60_000) return;
  syncWaitWarnings.set(path, now);
  try {
    process.stderr.write(`h2a mutation_lock: sync flock wait on ${lockFile} entered while an async local turn is queued; prefer mutationLockAsync on this loop\n`);
  } catch { /* diagnostic only */ }
}
// #826 A1: passive progress view of the local FIFO. Memory only, never a lock
// attempt, so a reader outside a wedged critical section still gets an answer.
// Only a queue a reader asked about keeps its counters for good; every other
// entry is dropped as soon as its queue goes idle, so the instrumentation
// retains nothing the FIFO itself would not.
const localQueueProgress = new Map();

// The counters must describe exactly the FIFO the lock queues on, so they are
// keyed the way `localQueues` keys them: `join`, never `resolve`. A relative
// directory and its absolute form are two FIFO keys, hence two counter sets.
function queueKey(directory, lockFile) { return join(directory, lockFile); }

function queueProgressFor(key) {
  let entry = localQueueProgress.get(key);
  if (!entry) localQueueProgress.set(key, (entry = { depth: 0, holderSeq: 0, holderLabel: null, holderStartedAt: null, watched: false }));
  return entry;
}

/** Frees an idle queue's counters unless a reader asked to watch that queue. */
function releaseQueueProgress(key, progress) {
  if (progress.watched || progress.depth > 0) return;
  if (localQueueProgress.get(key) === progress) localQueueProgress.delete(key);
}

/** Lock-free read of one lock file's queue; never creates, stats or opens the file. */
export function readLockQueueSnapshot(directory, lockFile = '.mutation.lock') {
  // Reading is the watch: pin this queue's counters so holderSeq stays
  // monotonic across idle periods instead of restarting from zero.
  const entry = queueProgressFor(queueKey(directory, lockFile));
  entry.watched = true;
  return { depth: entry.depth, holderSeq: entry.holderSeq, holderLabel: entry.holderLabel };
}

/**
 * Bounded fair wait for one governance mutation lock (conductor
 * claim/grant/revoke/reconcile). These used a single `--nonblock` try on
 * `.presence.lock`, which a fleet of heartbeat writers wins almost every
 * time. A `flock --timeout` instead queues in the kernel behind the
 * current holder and is granted in turn; 5 s per lock bounds `bothLocks`
 * acquisition at ~10 s total. Heartbeats, conversely, must NOT wait like
 * this while fresh (see SessionRegistry `heartbeatLockWaitMs`).
 */
export const GOVERNANCE_MUTATION_LOCK_WAIT_MS = 5_000;

export class MutationLockUnavailableError extends Error {
  /** @param {{ status?: number | null, signal?: NodeJS.Signals | null, error?: unknown, holder?: string | null, holderAgeMs?: number | null, source?: string | null }} [result] */
  constructor(result = {}) {
    super('mutation_lock_unavailable', { cause: result?.error });
    this.name = 'MutationLockUnavailableError';
    this.code = 'mutation_lock_unavailable';
    this.status = result?.status ?? null;
    this.signal = result?.signal ?? null;
    // Diagnosis: who held the turn, its age, and which layer refused.
    this.holder = result?.holder ?? null;
    this.holderAgeMs = result?.holderAgeMs ?? null;
    this.source = result?.source ?? null;
  }
}

/** Refusal for in-process FIFO contention, shared by the sync and async paths. */
function localQueueUnavailable(path, prevEntry) {
  const live = localQueueProgress.get(path);
  const startedAt = live?.holderStartedAt ?? prevEntry?.startedAt ?? null;
  return new MutationLockUnavailableError({
    status: 1, signal: null, source: 'local-queue',
    holder: live?.holderLabel ?? prevEntry?.label ?? null,
    holderAgeMs: startedAt !== null ? Math.max(0, Math.round(performance.now() - startedAt)) : null,
  });
}

function abortedError() {
  const error = new Error('mutation_lock_aborted');
  error.name = 'AbortError';
  error.code = 'mutation_lock_aborted';
  return error;
}

export function withoutLockOwnership(fn) {
  return lockOwnership.run(undefined, fn);
}

// Linux OFD flock: inherited fd 3 shares the parent's open description. The
// kernel releases the exclusion on crash. No PID scan or stale-file deletion.
// The flock binary is resolved from a fixed allow-list of trusted absolute
// system paths, never from PATH. util-linux flock is a profile prerequisite;
// refusal has no PID-lock fallback.
export const MUTATION_FLOCK_TOOLS = Object.freeze(['/usr/bin/flock', '/bin/flock']);

function isQualifiedFlockTool(candidate) {
  let tool, parent;
  try {
    tool = fs.statSync(candidate);
    parent = fs.statSync(dirname(candidate));
  } catch {
    return false;
  }
  // System files can be UID-mapped to nobody inside the lab. Require that
  // this UID cannot replace the executable through its file or directory.
  return tool.uid !== process.getuid() && parent.uid !== process.getuid() &&
    !(tool.mode & 0o022) && !(parent.mode & 0o022);
}

export function resolveMutationFlock(candidates = MUTATION_FLOCK_TOOLS) {
  for (const candidate of candidates) {
    if (isQualifiedFlockTool(candidate)) return candidate;
  }
  throw new Error(`mutation_lock_unqualified: no qualified util-linux flock at ${[...candidates].join(', ') || 'no candidates'}; install util-linux and ensure the flock binary and its directory are owned by root and not writable by this UID, group, or others. flock is never resolved from PATH and there is no PID-file fallback by design.`);
}

function assertLockOrder(directory, lockFile) {
  if (lockFile !== '.mutation.lock') return;
  const store = lockOwnership.getStore();
  if (!store) return;
  const mutationPath = join(directory, '.mutation.lock');
  const presencePath = join(directory, '.presence.lock');
  if (store.has(presencePath) && !store.has(mutationPath)) {
    throw new Error('lock_order_violation');
  }
}

function openPrivateLockFd(lockPath) {
  const fd = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, 0o600);
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o777) !== 0o600) {
      throw new Error('private_lock_required');
    }
    return fd;
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

export function mutationLock(directory, fn, options = {}) {
  const { timeoutMs = 5000, nonBlocking = false, lockFile = '.mutation.lock', bothLocks = false } = options;
  if (bothLocks) {
    return mutationLock(directory, () =>
      mutationLock(directory, fn, { timeoutMs, nonBlocking, lockFile: '.presence.lock' }),
      { timeoutMs, nonBlocking, lockFile: '.mutation.lock', label: options.label });
  }
  privateDirectory(directory);
  assertLockOrder(directory, lockFile);
  const path = join(directory, lockFile);
  const store = lockOwnership.getStore();
  if (store?.has(path)) {
    const value = fn();
    if (value?.then) throw new Error('async_store_critical_section');
    return value;
  }
  const request = currentRequestLockBudget();
  if (request?.signal?.aborted) throw abortedError();
  const remaining = (request?.deadline ?? Infinity) - performance.now();
  if (remaining <= 0) throw new MutationLockUnavailableError({ source: 'request-budget' });
  const queued = localQueues.get(path);
  if (attachmentWrites.has(path)) throw localQueueUnavailable(path, queued);
  if (queued) {
    // A nonBlocking caller never waits and never warns: refuse in memory
    // through the FIFO diagnosis instead of spawning flock on this loop.
    if (nonBlocking) throw localQueueUnavailable(path, queued);
    warnSyncWaitBehindAsyncTurn(lockFile, path);
  }
  const fd = openPrivateLockFd(path);
  let granted = false;
  try {
    const tool = resolveMutationFlock();
    const wait = nonBlocking ? ['--nonblock'] : ['--timeout', (Math.min(remaining, Math.max(50, timeoutMs)) / 1000).toFixed(3)];
    const result = spawnSync(tool, ['--exclusive', ...wait, '3'],
      { stdio: ['ignore', 'ignore', 'ignore', fd], env: {} });
    if (result.status !== 0) {
      const live = localQueueProgress.get(path);
      throw new MutationLockUnavailableError({ ...result, source: 'kernel-flock',
        holder: live?.holderLabel ?? 'external-process',
        holderAgeMs: live?.holderStartedAt != null ? Math.max(0, Math.round(performance.now() - live.holderStartedAt)) : null });
    }
    if (request && performance.now() >= request.deadline) throw new MutationLockUnavailableError({ source: 'request-budget' });
    granted = true;
    publishHolder(path, options.label);
    const nextMap = new Map(store ?? undefined);
    nextMap.set(path, Symbol(lockFile));
    const value = lockOwnership.run(nextMap, fn);
    if (value?.then) throw new Error('async_store_critical_section');
    return value;
  } finally {
    if (granted) publishHolder(path, null);
    fs.closeSync(fd);
  }
}

async function acquireFlockFdAsync(directory, lockFile, { nonBlocking, waitMs, deadline, requestDeadline, onLockAttempt, label, signal }) {
  privateDirectory(directory);
  assertLockOrder(directory, lockFile);
  const path = join(directory, lockFile);
  const store = lockOwnership.getStore();
  if (store?.has(path)) {
    onLockAttempt?.(lockFile === '.presence.lock' ? 'presence' : 'mutation', 'taken');
    return { path, alreadyHeld: true, release() {} };
  }
  // `waitMs` is the bounded blocking variant of `nonBlocking`: callers share
  // the intra-process FIFO queue and wait on flock against one shared deadline,
  // refusing with MutationLockUnavailableError once `waitMs` elapses. Pure
  // `--nonblock` (`waitMs === 0`) still refuses a busy local queue immediately.
  const bounded = waitMs > 0;
  const lockKind = lockFile === '.presence.lock' ? 'presence' : 'mutation';
  const entryLabel = label ?? `${lockKind}-lock`;
  // An aborted caller leaves no trace: no turn is taken and nothing is queued.
  if (signal?.aborted) throw abortedError();
  const prevEntry = localQueues.get(path);
  const prev = prevEntry?.tail ?? null;
  // `prevEntry` is the FIFO TAIL, so it is a waiter whenever the queue is
  // deeper than one: name the live holder first and fall back to the tail.
  const unavailable = () => localQueueUnavailable(path, prevEntry);
  if (nonBlocking && !bounded && prev) {
    onLockAttempt?.(lockKind, 'refused');
    throw unavailable();
  }

  const progress = queueProgressFor(path);
  let releaseTurn;
  const turn = new Promise(resolveTurn => { releaseTurn = resolveTurn; });
  // The ticket is the predecessor's ARRIVAL, not its departure: a waiter must
  // see its own deadline even when the holder is already running its section.
  const queueTail = prev ? prev.then(() => turn) : Promise.resolve(turn).then(() => turn);
  // TTL hook: a future turn TTL sweeps `startedAt` here; never release a turn
  // whose critical section is still running (that would break exclusion).
  const entry = { tail: queueTail, label: entryLabel, startedAt: performance.now() };
  localQueues.set(path, entry);
  progress.depth += 1;
  // Remove the entry only once the entire chain up to queueTail (including prev)
  // has settled, so a timed-out waiter never clears an active predecessor's slot
  // and lets a subsequent nonBlocking caller bypass the FIFO queue.
  void queueTail.finally(() => {
    if (localQueues.get(path) === entry) localQueues.delete(path);
  });
  let turnReleased = false;
  let granted = false;
  const cleanupQueue = () => {
    if (turnReleased) return;
    turnReleased = true;
    progress.depth = Math.max(0, progress.depth - 1);
    // Only the turn that was granted owns the label: a waiter that times out
    // must never clear a live holder.
    if (granted) {
      publishHolder(path, null);
      progress.holderLabel = null;
      progress.holderStartedAt = null;
    }
    // Departing: drop the slot BEFORE signalling, so a caller that arrives on
    // the same tick as the release never reads a departing turn as an active
    // predecessor (it would wait out its whole budget behind a dead holder).
    if (progress.depth === 0) localQueues.delete(path);
    releaseQueueProgress(path, progress);
    releaseTurn();
  };
  let fd;
  try {
    // Inside the try so an abort here still releases the turn in the catch.
    if (signal?.aborted) throw abortedError();
    if (prev) {
      const waitMs = Math.max(0, deadline - performance.now());
      let timer;
      let onAbort;
      // Bound BEFORE the handoff is awaited: a predecessor that outlives `waitMs`
      // must refuse this caller rather than hand it the turn.
      const waitFor = new Promise(resolveWait => {
        timer = setTimeout(() => resolveWait(true), waitMs);
      });
      const timedOut = await Promise.race([
        prev.then(() => false),
        ...(signal ? [new Promise(resolveWait => {
          onAbort = () => resolveWait('aborted');
          signal.addEventListener('abort', onAbort, { once: true });
        })] : []),
        waitFor
      ]);
      clearTimeout(timer);
      if (onAbort) signal.removeEventListener?.('abort', onAbort);
      if (timedOut === 'aborted') throw abortedError();
      if (timedOut) {
        onLockAttempt?.(lockKind, 'refused');
        throw unavailable();
      }
    }
    const remainingMs = deadline - performance.now();
    if ((!nonBlocking || bounded) && remainingMs <= 0) {
      onLockAttempt?.(lockKind, 'refused');
      throw unavailable();
    }
    // The wait above only ends on a handoff or on the local deadline. The flock
    // child below must therefore only get what is LEFT of the deadline, or a
    // bounded caller would wait its whole window twice.
    // The wait phase already spent its share of the deadline: the flock child
    // only gets what is left, so `waitMs` bounds the whole acquisition.
    const waitBudgetMs = (nonBlocking && !bounded) || !Number.isFinite(remainingMs) ? 5000 : Math.max(1, remainingMs);
    const remainingSec = Math.max(bounded ? 0.001 : 0.05,
      (Number.isFinite(remainingMs) ? remainingMs : 5000) / 1000).toFixed(3);
    fd = openPrivateLockFd(path);
    const tool = resolveMutationFlock();
    const args = bounded
      ? ['--exclusive', '--timeout', remainingSec, '3']
      : nonBlocking
        ? ['--exclusive', '--nonblock', '3']
        : ['--exclusive', '--timeout', remainingSec, '3'];
    const result = await new Promise(resolveFlock => {
      const child = spawn(tool, args, { stdio: ['ignore', 'ignore', 'ignore', fd], env: {} });
      let settled = false;
      // A caller that is already gone keeps no kernel wait: the catch below
      // closes the fd and releases the turn.
      const onAbort = () => child.kill('SIGKILL');
      const finish = res => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        signal?.removeEventListener?.('abort', onAbort);
        resolveFlock(res);
      };
      const killBudget = Math.ceil(waitBudgetMs) + 250;
      const killTimer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        finish({ status: null, signal: 'SIGKILL', error: new Error('flock_watchdog_timeout') });
      }, killBudget);
      killTimer.unref?.();
      child.once('error', error => finish({ status: null, signal: null, error }));
      child.once('exit', (status, signal) => finish({ status, signal, error: undefined }));
      // Registered late: the wait phase returned, so the caller is still here.
      if (signal?.aborted) onAbort();
      else signal?.addEventListener?.('abort', onAbort, { once: true });
    });
    // An abort during the flock wait must not enter the section: the catch
    // closes the fd and releases the turn.
    if (signal?.aborted) throw abortedError();
    // Order matters: a flock that refused already names the layer that refused,
    // so checking the budget first would relabel a kernel refusal as a local-queue one.
    if (result.status !== 0) {
      // A refused or timed-out flock leaves the file untouched: report it, so a
      // caller that asked for `nonBlocking` can tell contention from "no work".
      onLockAttempt?.(lockKind, 'refused');
      throw new MutationLockUnavailableError({ ...result, source: 'kernel-flock',
        holder: progress.holderLabel ?? 'external-process', holderAgeMs: Math.max(0, Math.round(performance.now() - entry.startedAt)) });
    }
    // The turn was granted on the very tick the budget expired: no lock is held
    // here (the fd closes in the catch), and the budget is what refused.
    if (performance.now() >= requestDeadline) throw new MutationLockUnavailableError({ source: 'request-budget' });
    onLockAttempt?.(lockKind, 'taken');
    progress.holderSeq += 1;
    publishHolder(path, entryLabel);
    progress.holderLabel = entryLabel;
    progress.holderStartedAt = performance.now();
    granted = true;
    const acquiredFd = fd;
    fd = undefined;
    let closed = false;
    return {
      path,
      alreadyHeld: false,
      release() {
        if (closed) return;
        closed = true;
        try { fs.closeSync(acquiredFd); } finally { cleanupQueue(); }
      }
    };
  } catch (error) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    cleanupQueue();
    throw error;
  }
}

function lockAcquirer(directory, options) {
  const { timeoutMs = 5000, nonBlocking = false, waitMs = 0, onLockAttempt, label } = options;
  const request = currentRequestLockBudget();
  const signal = options.signal ?? request?.signal;
  const requestDeadline = options.deadline ?? request?.deadline ?? Infinity;
  if (performance.now() >= requestDeadline) throw new MutationLockUnavailableError({ source: 'request-budget' });
  const deadline = Math.min(requestDeadline, performance.now() + (waitMs > 0 ? waitMs : timeoutMs));
  return lock => acquireFlockFdAsync(directory, lock, { nonBlocking, waitMs, deadline, requestDeadline, onLockAttempt, label, signal });
}

// Keep the FIFO turn and flock across durable attachment writes without
// granting reentrant ALS ownership. A synchronous waiter cannot block the
// loop that must complete the flush and release this turn.
export async function acquireAttachmentLock(directory, options = {}) {
  const h = await lockAcquirer(directory, options)('.mutation.lock');
  if (h.alreadyHeld) throw new Error('async_store_critical_section');
  attachmentWrites.add(h.path);
  return () => { attachmentWrites.delete(h.path); h.release(); };
}

export async function mutationLockAsync(directory, fn, options = {}) {
  const { bothLocks = false, lockFile = '.mutation.lock' } = options;
  const acquire = lockAcquirer(directory, options);
  if (bothLocks) {
    const h1 = await acquire('.mutation.lock');
    try {
      const h2 = await acquire('.presence.lock');
      try {
        const nextMap = new Map(lockOwnership.getStore() ?? undefined);
        nextMap.set(h1.path, Symbol('.mutation.lock'));
        nextMap.set(h2.path, Symbol('.presence.lock'));
        const value = lockOwnership.run(nextMap, fn);
        if (value?.then) throw new Error('async_store_critical_section');
        return value;
      } finally {
        h2.release();
      }
    } finally {
      h1.release();
    }
  }
  const h = await acquire(lockFile);
  try {
    if (h.alreadyHeld) {
      const value = fn();
      if (value?.then) throw new Error('async_store_critical_section');
      return value;
    }
    const nextMap = new Map(lockOwnership.getStore() ?? undefined);
    nextMap.set(h.path, Symbol(lockFile));
    const value = lockOwnership.run(nextMap, fn);
    if (value?.then) throw new Error('async_store_critical_section');
    return value;
  } finally {
    h.release();
  }
}

export function withExecution(authority, fn) { return execution.run(authority, fn); }
export function currentExecution() { return execution.getStore(); }
export function writerDirectory(root) { return join(resolve(root), '.h2a-writer-control'); }
export function readWriterGate(directory) { return readState(join(directory, 'control.json'), 'writerControl')?.value.gate; }

function establishWriterControlBody(root, stateDirectory, directory) {
  const path = join(directory, 'control.json');
  const prior = readState(path, 'writerControl');
  if (prior) {
    if (prior.value.root !== resolve(root) || prior.value.stateDirectory !== resolve(stateDirectory)) throw new Error('store_authority_mismatch');
    return prior.value;
  }
  return publishState(path, { schemaVersion: 1, revision: 1, root: resolve(root), stateDirectory: resolve(stateDirectory),
    gate: 'OPEN', handoverId: null, restriction: 'store_writer_set_unknown', closureEvidenceDigest: null }, 'writerControl').value;
}

export function establishWriterControl(root, stateDirectory, options = {}) {
  const directory = writerDirectory(root);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  return mutationLock(directory, () => establishWriterControlBody(root, stateDirectory, directory), options);
}

export async function establishWriterControlAsync(root, stateDirectory, options = {}) {
  const directory = writerDirectory(root);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  return mutationLockAsync(directory, () => establishWriterControlBody(root, stateDirectory, directory), options);
}

function updateWriterControlBody(directory, changes) {
  const path = join(directory, 'control.json'), old = readState(path, 'writerControl');
  if (!old) throw new Error('store_writer_set_unknown');
  return replaceState(path, { ...old.value, ...changes, revision: old.value.revision + 1 }, 'writerControl', old).value;
}

export function updateWriterControl(root, changes, options = {}) {
  const directory = writerDirectory(root);
  return mutationLock(directory, () => updateWriterControlBody(directory, changes), { ...options, bothLocks: true });
}

export async function updateWriterControlAsync(root, changes, options = {}) {
  const directory = writerDirectory(root);
  return mutationLockAsync(directory, () => updateWriterControlBody(directory, changes), { ...options, bothLocks: true });
}

function assertWriterMutationAccess(root, directory, domain) {
  const control = readState(join(directory, 'control.json'), 'writerControl')?.value;
  if (!control || control.root !== resolve(root)) throw new Error('store_writer_set_unknown');
  const authority = execution.getStore();
  if (authority?.root === resolve(root)) {
    if (domain !== 'presence' && authority.operation) authority.ledger.assertOperation(authority.operation);
    else {
      authority.registry.assertOwner(authority.token, authority.cleanup ? ['ACTIVE', 'FROZEN'] : ['ACTIVE']);
      if (control.gate !== 'OPEN' && !authority.cleanup) throw new Error('store_admission_closed');
    }
  } else if (control.gate !== 'OPEN') throw new Error('store_admission_closed');
  return control;
}

// The same lock guards gate changes and business writes. Operation rights are
// distinct from attachment rights; admitted work can finish under a barrier.
export function withWriterMutation(root, domain, fn, options = {}) {
  const directory = writerDirectory(root);
  if (!fs.existsSync(directory)) return fn(); // Legacy/unmanaged normal operation, never proof of continuity.
  return mutationLock(directory, () => {
    assertWriterMutationAccess(root, directory, domain);
    return fn();
  }, options);
}

export async function withWriterMutationAsync(root, domain, fn, options = {}) {
  const directory = writerDirectory(root);
  if (!fs.existsSync(directory)) {
    const value = fn();
    if (value?.then) throw new Error('async_store_critical_section');
    return value;
  }
  return mutationLockAsync(directory, () => {
    assertWriterMutationAccess(root, directory, domain);
    return fn();
  }, options);
}

function presenceNeedsDualLock(root, options = {}) {
  if (options.requireMutationLock) return true;
  const authority = execution.getStore();
  if (authority?.root === resolve(root)) {
    const owner = readState(authority.registry.ownerPath(authority.token.attachmentId), 'ownership')?.value;
    if (owner?.presenceSessionId?.startsWith('pending:')) return true;
  }
  return false;
}

const NEED_DUAL_RETRY = Symbol('presence_need_dual_retry');

function runPresenceCritical(root, directory, sessionId, instance, fn, holdsMutationLock) {
  assertWriterMutationAccess(root, directory, 'presence');
  // Existing-row identity must be read after taking the presence lock.
  const resolvedInstance = typeof instance === 'function' ? instance() : instance;
  const authority = execution.getStore();
  if (authority?.root === resolve(root)) {
    const owner = authority.registry.assertOwner(authority.token, authority.cleanup ? ['ACTIVE', 'FROZEN'] : ['ACTIVE']).value;
    if (owner.presenceSessionId.startsWith('pending:') && resolvedInstance) {
      if (!holdsMutationLock) return NEED_DUAL_RETRY;
      if (owner.expectedInstance !== 'identity_disabled' && owner.expectedInstance !== resolvedInstance) throw new Error('presence_ownership_mismatch');
      authority.registry.updateIdentity(authority.token, sessionId, resolvedInstance);
      // This turn changed attachment ownership, so it is not a pure renewal.
      return fn(false);
    } else if (owner.presenceSessionId !== sessionId || (resolvedInstance && owner.expectedInstance !== resolvedInstance)) {
      throw new Error('presence_ownership_mismatch');
    }
  }
  return fn(true);
}

/** Presence ownership is per target, not merely per process or store root. */
export function withPresenceMutation(root, sessionId, instance, fn, options = {}) {
  const directory = writerDirectory(root);
  if (!fs.existsSync(directory)) return fn(false);
  const dual = presenceNeedsDualLock(root, options);
  const lockOpts = dual
    ? { timeoutMs: options.timeoutMs, nonBlocking: options.nonBlocking, bothLocks: true }
    : { timeoutMs: options.timeoutMs, nonBlocking: options.nonBlocking, lockFile: '.presence.lock' };
  const result = mutationLock(directory, () => runPresenceCritical(root, directory, sessionId, instance, fn, dual), lockOpts);
  if (result === NEED_DUAL_RETRY) {
    return mutationLock(directory, () => runPresenceCritical(root, directory, sessionId, instance, fn, true), {
      timeoutMs: options.timeoutMs, nonBlocking: options.nonBlocking, bothLocks: true
    });
  }
  return result;
}

export async function withPresenceMutationAsync(root, sessionId, instance, fn, options = {}) {
  const directory = writerDirectory(root);
  if (!fs.existsSync(directory)) {
    const value = fn(false);
    if (value?.then) throw new Error('async_store_critical_section');
    return value;
  }
  const dual = presenceNeedsDualLock(root, options);
  // A presence write takes the presence lock, and the mutation lock too while
  // ownership is still pending; the caller must see whichever one refuses.
  const forward = options.onLockAttempt;
  const observed = forward
    ? { onLockAttempt: (lock, outcome) => forward(lock, outcome) }
    : {};
  const forwarded = { timeoutMs: options.timeoutMs, nonBlocking: options.nonBlocking, waitMs: options.waitMs, label: options.label, signal: options.signal };
  const lockOpts = dual
    ? { ...observed, ...forwarded, bothLocks: true }
    : { ...observed, ...forwarded, lockFile: '.presence.lock' };
  const result = await mutationLockAsync(directory, () => runPresenceCritical(root, directory, sessionId, instance, fn, dual), lockOpts);
  if (result === NEED_DUAL_RETRY) {
    return mutationLockAsync(directory, () => runPresenceCritical(root, directory, sessionId, instance, fn, true), {
      ...observed, ...forwarded, bothLocks: true
    });
  }
  return result;
}
