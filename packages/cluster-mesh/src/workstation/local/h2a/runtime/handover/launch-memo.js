import fs from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { digest } from './wire.js';
import { readState, publishState, replaceState } from './state.js';
import { ownerLiveness, currentIdentity } from './admission.js';
import { MutationLockUnavailableError, withRequestLockBudget } from './mutation.js';
import { deadOwnerSettled } from './ownership.js';
import { stoppedReceiptFacts } from './launch-receipt.js';

function isTerminalResult(result) {
  return ['started', 'stopped', 'not-started'].includes(result?.state) ||
    (result?.kind === 'h2a.run.failure' && result.version === 1 && result.state === 'exited' && result.stopped === true) ||
    (result?.kind === 'h2a.run.completion' && result.state === 'done' && result.exitCode === 0) ||
    (result?.kind === 'h2a.run.failure' && result.version === 1 && result.state === 'failed' &&
      Number.isInteger(result.exitCode) && result.exitCode >= 0);
}

// Bookkeeping after the spawn must never become a refusal: the lane exists.
// The warning carries the real cause: the lock code only for a genuine lock
// refusal, otherwise the error's own code (or a distinct bookkeeping code).
// `bookkeepingIncomplete` is the settlement fact callers and reconciliation
// read; the warning stays diagnostic only and is never a predicate.
function warned(terminal, spawned, error) {
  if (!spawned && terminal.state !== 'started') return null;
  const locked = error instanceof MutationLockUnavailableError || error?.code === 'mutation_lock_unavailable';
  const code = locked ? 'mutation_lock_unavailable'
    : typeof error?.code === 'string' && error.code ? error.code : 'launch_bookkeeping_failed';
  return { ...terminal, ...(spawned ? { childProcessIdentity: spawned } : {}),
    bookkeepingIncomplete: true, bookkeepingWarning: { code } };
}

// The launcher child is the delegated executor of both launch admissions.
// Only a proven death counts: an unrecorded, alive or unknown launcher never does.
function launcherProvablyDead(memo) {
  if (!memo.childProcessIdentity) return false;
  try { return ownerLiveness({ processIdentity: memo.childProcessIdentity }, currentIdentity()) === 'dead'; }
  catch { return false; }
}

export class LaunchJournal {
  constructor({ registry, token, ledger, root }) { Object.assign(this, { registry, token, ledger, root }); }
  path(name) { return join(this.registry.directory, `launch-${digest({ attachmentId: this.token.attachmentId, launchName: name }).slice(7)}.json`); }
  memos() {
    this.registry.syncIfExternalChange();
    const map = this.registry.launchesByAttachment.get(this.token.attachmentId);
    return map ? [...map.values()] : [];
  }
  argumentsDigest(request) { const { launchAuthority: _authority, signal: _signal, ...args } = request; return digest(args); }
  result(memo) { return memo.terminalResult ?? { state: memo.state === 'unknown' || memo.state === 'reserved' ? 'unknown' : 'launching', launchId: memo.launchId, retrySafe: false }; }
  operation(memo, kind) {
    return this.ledger.getOperation(`${memo.launchId}:${kind}`);
  }
  launch(request, execute) {
    const reserved = this.registry.withLock(() => {
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(request.name)) throw new Error('launch_name_invalid');
      const path = this.path(request.name), old = readState(path, 'launchMemo');
      const initialArgumentsDigest = this.argumentsDigest(request);
      if (old) {
        if (old.value.initialArgumentsDigest !== initialArgumentsDigest) throw new Error('launch_arguments_conflict');
        return { existing: this.reconcileMemo(old) };
      }
      this.registry.assertOwner(this.token);
      const launchId = randomUUID(), secret = randomUUID();
      const launchReceiptReference = relative(resolve(this.root), join(resolve(request.workspace), '.h2a', 'runs', request.name, 'launch.json'));
      // Receipt access cannot escape the namespace/workspace captured by this authority.
      if (launchReceiptReference.startsWith('../') || !launchReceiptReference) throw new Error('launch_workspace_outside_root');
      const memo = { schemaVersion: 1, attachmentId: this.token.attachmentId, launchName: request.name, launchId,
        initialArgumentsDigest, state: 'reserved', executionOwner: this.token.ownerProcessIdentity,
        childProcessIdentity: null, launchReceiptReference, launchTokenBinding: digest(secret), briefReceipt: null, terminalResult: null, retrySafe: false };
      const locPath = join(this.registry.directory, `launch-location-${launchId}.json`);
      const location = { schemaVersion: 1, launchId,
        attachmentId: this.token.attachmentId, workspaceRoot: resolve(this.root), delegation: request.delegation ?? null };
      publishState(locPath, location, 'launchLocation');
      this.registry.recordLaunchLocation(locPath, location);
      publishState(path, memo, 'launchMemo');
      this.registry.recordLaunchMemo(path, memo);
      this.registry.bump();
      this.ledger.begin(this.token, `${launchId}:child`, 'child');
      this.ledger.begin(this.token, `${launchId}:brief`, 'brief');
      const observed = readState(path, 'launchMemo');
      const launchingMemo = { ...memo, state: 'launching' };
      replaceState(path, launchingMemo, 'launchMemo', observed);
      this.registry.recordLaunchMemo(path, launchingMemo);
      this.registry.bump();
      return { path, memo, secret };
    });
    if (reserved.existing) return this.result(reserved.existing);
    let spawned = null, launcherOnly = false;
    // Mirror the async variant: record the spawn BEFORE taking the lock, so a
    // lock failure here cannot hide a child that already runs.
    const onSpawn = (childProcessIdentity, isLauncher = false) => {
      spawned = childProcessIdentity;
      launcherOnly = isLauncher;
      try {
        return this.registry.withLock(() => {
          const old = readState(reserved.path, 'launchMemo');
          const updated = { ...old.value, childProcessIdentity };
          replaceState(reserved.path, updated, 'launchMemo', old);
          this.registry.recordLaunchMemo(reserved.path, updated);
          this.registry.bump();
        });
      } catch { return undefined; } // Best effort: finish records the in-memory identity.
    };
    const finish = result => {
      const terminal = result && typeof result === 'object' ? result : { state: 'unknown', retrySafe: false };
      try {
        return this.registry.withLock(() => {
          const old = readState(reserved.path, 'launchMemo');
          const memo = { ...old.value, state: isTerminalResult(terminal) ? 'completed' : 'unknown',
            childProcessIdentity: old.value.childProcessIdentity ?? spawned,
            terminalResult: terminal, briefReceipt: terminal.prompt?.delivered === true ? { delivered: true, launchId: old.value.launchId } : null,
            retrySafe: terminal.state === 'not-started' && terminal.retrySafe === true };
          // Persist the final reply before the HTTP/MCP response can be lost.
          replaceState(reserved.path, memo, 'launchMemo', old);
          this.registry.recordLaunchMemo(reserved.path, memo);
          this.registry.bump();
          this.settleAdmissions(memo);
          return terminal;
        });
      } catch (error) {
        const warnedTerminal = warned(terminal, spawned, error);
        if (warnedTerminal) return warnedTerminal;
        throw error;
      }
    };
    // The launch already spawned: whatever fails later, the caller must see
    // the lane and never an `unknown` that invites a second writer.
    const fail = error => spawned && !launcherOnly
      ? warned({ state: 'started', launchId: reserved.memo.launchId, launchName: request.name,
        workspace: request.workspace, retrySafe: false }, spawned, error)
      : { state: 'unknown', launchId: reserved.memo.launchId, retrySafe: false, error: String(error) };
    let result;
    try { result = execute({ ...request, launchAuthority: { token: reserved.secret, launchId: reserved.memo.launchId, onSpawn } }); }
    catch (error) { return finish(fail(error)); }
    // A failure AFTER the final memo is persisted must never replace its
    // proven result with UNKNOWN. Reconciliation closes the remaining ledger.
    // The failure outcome is itself persisted, so a reconcile of this launch
    // reads the same terminal the caller got instead of an open `launching`.
    return result?.then
      // `fail` itself may fail (memo write, lock): a rejection here would let
      // the caller fall back to `unknown` after a proven spawn, so the last
      // resort answers the lane without claiming the persisted terminal.
      ? result.then(finish, error =>
        Promise.resolve(finish(fail(error))).catch(() => fail(error)))
      : finish(result);
  }
  async launchAsync(request, execute) {
    const reserved = await this.registry.withLockAsync(() => {
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(request.name)) throw new Error('launch_name_invalid');
      const path = this.path(request.name), old = readState(path, 'launchMemo');
      const initialArgumentsDigest = this.argumentsDigest(request);
      if (old) {
        if (old.value.initialArgumentsDigest !== initialArgumentsDigest) throw new Error('launch_arguments_conflict');
        return { existing: this.reconcileMemo(old) };
      }
      this.registry.assertOwner(this.token);
      const launchId = randomUUID(), secret = randomUUID();
      const launchReceiptReference = relative(resolve(this.root), join(resolve(request.workspace), '.h2a', 'runs', request.name, 'launch.json'));
      if (launchReceiptReference.startsWith('../') || !launchReceiptReference) throw new Error('launch_workspace_outside_root');
      const memo = { schemaVersion: 1, attachmentId: this.token.attachmentId, launchName: request.name, launchId,
        initialArgumentsDigest, state: 'reserved', executionOwner: this.token.ownerProcessIdentity,
        childProcessIdentity: null, launchReceiptReference, launchTokenBinding: digest(secret), briefReceipt: null, terminalResult: null, retrySafe: false };
      const locPath = join(this.registry.directory, `launch-location-${launchId}.json`);
      const location = { schemaVersion: 1, launchId,
        attachmentId: this.token.attachmentId, workspaceRoot: resolve(this.root), delegation: request.delegation ?? null };
      publishState(locPath, location, 'launchLocation');
      this.registry.recordLaunchLocation(locPath, location);
      publishState(path, memo, 'launchMemo');
      this.registry.recordLaunchMemo(path, memo);
      this.registry.bump();
      this.ledger.begin(this.token, `${launchId}:child`, 'child');
      this.ledger.begin(this.token, `${launchId}:brief`, 'brief');
      const observed = readState(path, 'launchMemo');
      const launchingMemo = { ...memo, state: 'launching' };
      replaceState(path, launchingMemo, 'launchMemo', observed);
      this.registry.recordLaunchMemo(path, launchingMemo);
      this.registry.bump();
      return { path, memo, secret };
    });
    if (reserved.existing) return this.result(reserved.existing);
    let spawnWrite = Promise.resolve();
    // The memo write below is best effort; the final memo still records the launcher.
    let spawned = null, launcherOnly = false;
    const onSpawn = (childProcessIdentity, isLauncher = false) => {
      spawned = childProcessIdentity;
      launcherOnly = isLauncher;
      const p = this.registry.withLockAsync(() => {
        const old = readState(reserved.path, 'launchMemo');
        if (!old || old.value.state === 'completed') return;
        const updated = { ...old.value, childProcessIdentity };
        replaceState(reserved.path, updated, 'launchMemo', old);
        this.registry.recordLaunchMemo(reserved.path, updated);
        this.registry.bump();
      }).catch(() => { /* best effort; terminal memo write or reconciliation settles state */ });
      spawnWrite = spawnWrite.then(() => p);
      return p;
    };
    const finish = async result => {
      await spawnWrite;
      const terminal = result && typeof result === 'object' ? result : { state: 'unknown', retrySafe: false };
      let persistedTerminal = false;
      try {
        return await withRequestLockBudget(undefined, () => this.registry.withLockAsync(() => {
          const old = readState(reserved.path, 'launchMemo');
          const memo = { ...old.value, state: isTerminalResult(terminal) ? 'completed' : 'unknown',
            childProcessIdentity: old.value.childProcessIdentity ?? spawned,
            terminalResult: terminal, briefReceipt: terminal.prompt?.delivered === true ? { delivered: true, launchId: old.value.launchId } : null,
            retrySafe: terminal.state === 'not-started' && terminal.retrySafe === true };
          replaceState(reserved.path, memo, 'launchMemo', old);
          this.registry.recordLaunchMemo(reserved.path, memo);
          this.registry.bump();
          persistedTerminal = true;
          try {
            this.settleAdmissions(memo);
          } catch {
            // Terminal memo is already durable; reconciliation closes remaining ledger entries.
          }
          return terminal;
        }));
      } catch (error) {
        if (persistedTerminal) return terminal;
        const warnedTerminal = warned(terminal, spawned, error);
        if (warnedTerminal) return warnedTerminal;
        throw error;
      }
    };
    // Same rule as the sync variant: a proven spawn outranks any later failure.
    const fail = error => spawned && !launcherOnly
      ? warned({ state: 'started', launchId: reserved.memo.launchId, launchName: request.name,
        workspace: request.workspace, retrySafe: false }, spawned, error)
      : { state: 'unknown', launchId: reserved.memo.launchId, retrySafe: false, error: String(error) };
    let result;
    try { result = await execute({ ...request, launchAuthority: { token: reserved.secret, launchId: reserved.memo.launchId, onSpawn } }); }
    catch (error) { return finish(fail(error)); }
    return finish(result);
  }
  reconcile(request) {
    return this.registry.withLock(() => {
      const path = this.path(request.name), old = readState(path, 'launchMemo');
      if (!old || old.value.initialArgumentsDigest !== this.argumentsDigest(request)) throw new Error('launch_arguments_conflict');
      return this.result(this.reconcileMemo(old));
    });
  }
  reconcileMemo(old) {
    const memo = old.value;
    if (memo.state === 'completed') {
      if (this.closeOrphanedAdmissions(memo)) return memo;
      this.settleAdmissions(memo);
      return memo;
    }
    let terminalResult = memo.terminalResult;
    if (!isTerminalResult(terminalResult)) {
      const receipt = this.launchReceipt(memo);
      // A preliminary receipt cannot settle a later, unconfirmed rollback.
      const unconfirmedRollback = terminalResult?.kind === 'h2a.run.failure' &&
        terminalResult.stopped === false && ['unknown', 'host-modal', 'provider-blocked'].includes(terminalResult.state);
      if (receipt?.state === 'started' && !unconfirmedRollback) {
        terminalResult = { state: 'started', ok: true, launchId: memo.launchId, launchName: memo.launchName,
          workspace: resolve(this.root, memo.launchReceiptReference, '../../../..'), retrySafe: false,
          bookkeepingIncomplete: true, recoveredFromReceipt: true };
      } else if (receipt?.state === 'stopped' && !unconfirmedRollback) {
        terminalResult = { state: 'stopped', launchId: memo.launchId, retrySafe: false,
          ...stoppedReceiptFacts(receipt) };
      } else {
        this.closeOrphanedAdmissions(memo);
        return memo;
      }
    }
    const path = this.path(memo.launchName);
    // Promote older terminal results while preserving any delivery evidence.
    const completed = { ...memo, state: 'completed', terminalResult };
    replaceState(path, completed, 'launchMemo', old);
    this.registry.recordLaunchMemo(path, completed);
    this.registry.bump();
    this.settleAdmissions(completed);
    return completed;
  }
  // The token-bound launch receipt; undefined when absent, unreadable or foreign.
  launchReceipt(memo) {
    try {
      const receiptPath = join(this.root, memo.launchReceiptReference);
      if (!fs.lstatSync(receiptPath).isFile()) return undefined;
      const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
      return typeof receipt?.token === 'string' && digest(receipt.token) === memo.launchTokenBinding ? receipt : undefined;
    } catch { return undefined; }
  }
  settleAdmissions(memo) {
    if (memo.terminalResult?.recoveredFromReceipt === true) {
      // The receipt proves the child exists. Leave brief delivery for the
      // executor's final reply or the dead-owner guard.
      this.finishAdmission(memo, 'child', { state: 'started', receipt: memo.launchReceiptReference });
      this.closeOrphanedAdmissions(memo);
      return;
    }
    // The dead-owner guard owns the settlement of a lane nobody can finish: it
    // closes the admissions or hands them back, and publishing the delegation
    // for them would re-emit a durable effect on every reconciliation.
    if (this.closeOrphanedAdmissions(memo)) return;
    this.publishDelegation(memo, memo.terminalResult);
    // An incomplete bookkeeping leaves the admissions unproven even though the
    // child is proven started. Only a dead launcher may close them (above);
    // while it lives the drain keeps blocking, exactly like a failed launch.
    const incomplete = memo.terminalResult?.bookkeepingIncomplete === true;
    const unknown = incomplete || memo.state !== 'completed';
    this.finishAdmission(memo, 'child', memo.terminalResult, unknown);
    this.finishAdmission(memo, 'brief', memo.briefReceipt ?? memo.terminalResult, unknown);
  }
  // A failed launch (prompt undelivered, capture failure, refused start) leaves
  // a final reply whose outcome is unproven. Once its launcher is provably dead
  // nobody can ever finish the child and brief admissions: close them with a
  // durable trace instead of blocking every later drain. The memo keeps its
  // unknown reply, so a later stopped receipt can still promote it. A launch
  // still executing here (reserved, launching) is never closed this way.
  closeOrphanedAdmissions(memo) {
    const open = ['child', 'brief'].map(kind => this.operation(memo, kind))
      .filter(operation => operation && operation.state !== 'completed' && !deadOwnerSettled(operation));
    // An idempotent replay: the settlement is already recorded, so this
    // reconciliation must not touch the ledger again.
    const settled = Boolean(memo.terminalResult) && memo.terminalResult.bookkeepingIncomplete !== true;
    if (open.length === 0 && (settled || memo.state === 'completed')) return true;
    // A spawned child settles the spawn question but not the admissions: when
    // its post-spawn bookkeeping failed the dead launcher can no longer settle
    // them either, so `started` + incomplete bookkeeping closes like `unknown`.
    // Clean bookkeeping, a live owner and `launching` never close here.
    const state = memo.state === 'completed' ? memo.terminalResult?.state : memo.state;
    const incomplete = memo.terminalResult?.bookkeepingIncomplete === true;
    const canCloseOrphaned = state === 'unknown' ||
      (state === 'started' && incomplete);
    if (!canCloseOrphaned || !launcherProvablyDead(memo)) return false;
    const result = { state: 'unknown', reason: 'execution_owner_dead', launchId: memo.launchId };
    for (const operation of open) this.ledger.finish(operation, result);
    return true;
  }
  finishAdmission(memo, kind, result, unknown = false) {
    // Journal callers hold the mutation lock across the read and the finish.
    const operation = this.operation(memo, kind);
    if (!operation || operation.state === 'completed' || deadOwnerSettled(operation)) return;
    if (unknown && operation.state === 'unknown' && digest(operation.result) === digest(result)) return;
    this.ledger.finish(operation, result, unknown);
  }
  publishDelegation(memo, result) {
    if (result?.recoveredFromReceipt === true) return undefined;
    const location = this.registry.launchLocationsById.get(memo.launchId)
      ?? readState(join(this.registry.directory, `launch-location-${memo.launchId}.json`), 'launchLocation')?.value;
    if (!location || location.attachmentId !== memo.attachmentId) throw new Error('launch_location_missing');
    if (location.delegation === null) return undefined;
    const operation = this.operation(memo, 'child');
    if (!operation) throw new Error('operation_fenced');
    return this.ledger.publishEffect(operation, { type: 'launch-delegation', launchId: memo.launchId,
      delegation: location.delegation, terminalResult: result });
  }
  /** @param {{generation: string, processIdentity: object} | undefined} [scope] */
  static reconcileAll(registry, ledger, scope = undefined) {
    registry.withLock(() => {
      for (const memo of registry.allLaunchMemos()) {
        if (scope && digest(memo.executionOwner) !== digest(scope.processIdentity)) continue;
        const location = registry.launchLocationsById.get(memo.launchId)
          ?? readState(join(registry.directory, `launch-location-${memo.launchId}.json`), 'launchLocation')?.value;
        if (!location || location.attachmentId !== memo.attachmentId) continue;
        const journal = new LaunchJournal({ registry, ledger, token: { attachmentId: memo.attachmentId }, root: location.workspaceRoot });
        // A settled memo still needs the dead-owner guard: its terminal may be
        // a `started` lane whose post-spawn bookkeeping never completed.
        const observed = readState(journal.path(memo.launchName), 'launchMemo');
        if (observed) journal.reconcileMemo(observed);
      }
    });
  }
}
