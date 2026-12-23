import fs from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { digest, canonicalBytes } from './wire.js';
import { validate, safeRelative } from './formats.js';
import { privateDirectory, readState, publishState, replaceState, writeAttachmentState, StateIncarnationChangedError } from './state.js';
import { mutationLock, mutationLockAsync, readWriterGate, currentExecution } from './mutation.js';
import { ownerLiveness, currentIdentity } from './admission.js';
import { WAKE_ATTEMPTS_EXHAUSTED, WAKE_RECEIPT_UNKNOWN } from './wake.js';

export const MAX_RETAINED_TERMINAL_PER_FAMILY = 64;
export const MAX_EFFECTS_PER_ACTIVE_ATTACHMENT = 256;
export const SYNC_HYDRATE_FILE_CEILING = 128;
export const MIGRATION_SCAN_BATCH_SIZE = 100;
// Amortize the directory, manifest and participant revision fsyncs across
// startup migration. Manual compaction and restore keep their 32-file batches.
export const MIGRATION_COMMIT_BATCH_SIZE = 128;
const COMPACTION_COMMIT_BATCH_SIZE = 32;
export const MIGRATION_MAX_SLICE_MS = 8;
export const MIGRATION_SLICE_MEASURE_NAME = 'h2a:ledger-migration:slice';

function readThreadCpuUsage(previous = undefined) {
  if (typeof process.threadCpuUsage === 'function') {
    return process.threadCpuUsage(previous);
  }
  return process.cpuUsage(previous);
}

const ARCHIVED_OPERATION_CACHE_MAX = 256;
const MIGRATION_MAX_TRANSIENT_RETRIES = 6;
const MIGRATION_RETRY_BASE_DELAY_MS = 10;
const MIGRATION_RETRY_MAX_DELAY_MS = 500;
const TRANSIENT_MIGRATION_ERRNO = new Set(['EBUSY', 'EAGAIN', 'EMFILE', 'ENFILE', 'EINTR']);
const LAUNCH_MEMO_RE = /^launch-[a-f0-9]+\.json$/;
const LAUNCH_LOC_RE = /^launch-location-(.+)\.json$/;
const GEN_END_RE = /^generation-end-(.+)\.json$/;

function isTransientMigrationError(error) {
  if (!error) return false;
  if (error.message === 'mutation_lock_unavailable') return true;
  return typeof error.code === 'string' && TRANSIENT_MIGRATION_ERRNO.has(error.code);
}

const leaf = (kind, id) => `${kind}-${digest(id).slice(7)}.json`;

function statStamp(stat) {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function tryFileStamp(path) {
  try {
    return statStamp(fs.lstatSync(path, { bigint: true }));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

const SYNC_CONTENDED = Symbol('sync_contended');

function readStateToleratingSwap(filePath, schema, knownStamp = undefined, maxAttempts = 4) {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const stamp = attempt === 0 && knownStamp !== undefined ? knownStamp : tryFileStamp(filePath);
    if (stamp === null) return { status: 'absent', stamp: null, obs: undefined };
    try {
      const obs = readState(filePath, schema);
      if (!obs) return { status: 'absent', stamp: null, obs: undefined };
      return { status: 'ok', stamp, obs };
    } catch (error) {
      if (error instanceof StateIncarnationChangedError) continue;
      if (error?.code === 'ENOENT') return { status: 'absent', stamp: null, obs: undefined };
      throw error;
    }
  }
  return { status: 'contended', stamp: null, obs: undefined };
}

function fsyncDirectory(dirPath) {
  const fd = fs.openSync(dirPath, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function utcBatchDirName(now = new Date()) {
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  const d = String(now.getUTCDate()).padStart(2, '0');
  return `batch-${y}${m}${d}`;
}

function compareBigInt(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function classifyFamily(name) {
  if (name.startsWith('operation-')) return 'operations';
  if (name.startsWith('effect-')) return 'effects';
  if (GEN_END_RE.test(name)) return 'generationEnds';
  if (name.startsWith('ownership-')) return 'ownerships';
  if (LAUNCH_MEMO_RE.test(name) || LAUNCH_LOC_RE.test(name)) return 'launches';
  if (name.startsWith('wake-')) return 'wakes';
  if (name.startsWith('checkpoint-')) return 'checkpoints';
  return null;
}

export class OwnershipRegistry {
  constructor(options) {
    this.directory = options.directory;
    this.generation = options.generation;
    this.processIdentity = options.processIdentity;
    this.lockDirectory = options.lockDirectory ?? this.directory;
    this.readOnly = Boolean(options.readOnly);
    this.indeterminate = false;
    this.onIndeterminate = undefined;
    this.ledger = null;

    // In-memory indexes (L1 r4 §4.1)
    this.ownersById = new Map();
    this.launchesByAttachment = new Map();
    this.launchLocationsById = new Map();
    this.wakesByAttachment = new Map();
    this.rootFileStamps = new Map();
    this._rootMeta = new Map();
    this.lastRevisionStamp = null;
    // Contended hydration reads stay in this set + dirty stamp: next sync re-reads them.
    this._hydrationContended = false;
    this._contendedNames = new Set();

    privateDirectory(this.directory);
    this.revisionPath = join(this.directory, 'participant-revision.json');
    if (!options.skipSyncInit) {
      if (!this.readOnly) {
        this.withLock(() => {
          if (!readState(this.revisionPath, 'participantRevision')) {
            publishState(this.revisionPath, { schemaVersion: 1, revision: 1 }, 'participantRevision');
          }
        });
      }
      this._hydrateControlFiles();
    }
  }

  static async createAsync(options) {
    const registry = new OwnershipRegistry({ ...options, skipSyncInit: true });
    if (!registry.readOnly) {
      await registry.withLockAsync(() => {
        if (!readState(registry.revisionPath, 'participantRevision')) {
          publishState(registry.revisionPath, { schemaVersion: 1, revision: 1 }, 'participantRevision');
        }
      });
    }
    registry._hydrateControlFiles();
    return registry;
  }

  _hydrateControlFiles() {
    let entries;
    try {
      entries = fs.readdirSync(this.directory);
    } catch (error) {
      if (error.code === 'ENOENT') entries = [];
      else throw error;
    }
    this._initialJsonNames = entries.filter(n => n.endsWith('.json'));
    let contended = false;
    for (const name of this._initialJsonNames) {
      if (name.startsWith('ownership-') || LAUNCH_MEMO_RE.test(name) || LAUNCH_LOC_RE.test(name) || name.startsWith('wake-')) {
        if (this._ingestRootFile(name) === SYNC_CONTENDED) contended = true;
      }
    }
    // Never publish a clean stamp after a contended read: stay dirty so the next sync re-reads the skipped file.
    const dirty = contended || this._contendedNames.size > 0;
    this._hydrationContended = dirty;
    this.lastRevisionStamp = dirty ? null : tryFileStamp(this.revisionPath);
  }

  _ingestRootFile(name, knownStamp = undefined) {
    const filePath = join(this.directory, name);
    const stamp = knownStamp !== undefined ? knownStamp : tryFileStamp(filePath);
    if (stamp === null) {
      this._evictRootFile(name);
      return null;
    }
    if (name.startsWith('ownership-')) {
      const read = readStateToleratingSwap(filePath, 'ownership', stamp);
      if (read.status === 'contended') { this._contendedNames.add(name); return SYNC_CONTENDED; }
      if (read.status === 'absent') { this._evictRootFile(name); return null; }
      this._contendedNames.delete(name);
      this.ownersById.set(read.obs.value.attachmentId, read.obs.value);
      this.rootFileStamps.set(name, read.stamp);
      this._rootMeta.set(name, { kind: 'ownership', id: read.obs.value.attachmentId });
      return read.obs.value;
    }
    if (LAUNCH_MEMO_RE.test(name)) {
      const read = readStateToleratingSwap(filePath, 'launchMemo', stamp);
      if (read.status === 'contended') { this._contendedNames.add(name); return SYNC_CONTENDED; }
      if (read.status === 'absent') { this._evictRootFile(name); return null; }
      this._contendedNames.delete(name);
      this.recordLaunchMemo(name, read.obs.value, read.stamp);
      return read.obs.value;
    }
    if (LAUNCH_LOC_RE.test(name)) {
      const read = readStateToleratingSwap(filePath, 'launchLocation', stamp);
      if (read.status === 'contended') { this._contendedNames.add(name); return SYNC_CONTENDED; }
      if (read.status === 'absent') { this._evictRootFile(name); return null; }
      this._contendedNames.delete(name);
      this.recordLaunchLocation(name, read.obs.value, read.stamp);
      return read.obs.value;
    }
    if (name.startsWith('wake-')) {
      const read = readStateToleratingSwap(filePath, 'wakeIntent', stamp);
      if (read.status === 'contended') { this._contendedNames.add(name); return SYNC_CONTENDED; }
      if (read.status === 'absent') { this._evictRootFile(name); return null; }
      this._contendedNames.delete(name);
      this.recordWakeIntent(name, read.obs.value, read.stamp);
      return read.obs.value;
    }
    if (this.ledger) {
      return this.ledger._ingestLedgerRootFile(name, stamp);
    }
    return null;
  }

  _evictRootFile(name) {
    this._contendedNames.delete(name);
    this.rootFileStamps.delete(name);
    const meta = this._rootMeta.get(name);
    this._rootMeta.delete(name);
    if (meta) {
      if (meta.kind === 'ownership') {
        this.ownersById.delete(meta.id);
      } else if (meta.kind === 'launchMemo') {
        const m = this.launchesByAttachment.get(meta.attachmentId);
        if (m) {
          m.delete(meta.launchName);
          if (m.size === 0) this.launchesByAttachment.delete(meta.attachmentId);
        }
      } else if (meta.kind === 'launchLocation') {
        this.launchLocationsById.delete(meta.launchId);
      } else if (meta.kind === 'wakeIntent') {
        const m = this.wakesByAttachment.get(meta.attachmentId);
        if (m) {
          m.delete(meta.key);
          if (m.size === 0) this.wakesByAttachment.delete(meta.attachmentId);
        }
      }
    }
    if (this.ledger) {
      this.ledger._evictLedgerRootFile(name);
    }
  }

  recordOwner(value) {
    const name = leaf('ownership', value.attachmentId);
    const stamp = tryFileStamp(join(this.directory, name));
    this.ownersById.set(value.attachmentId, value);
    if (stamp !== null) this.rootFileStamps.set(name, stamp);
    this._rootMeta.set(name, { kind: 'ownership', id: value.attachmentId });
  }

  recordLaunchMemo(nameOrPath, memo, knownStamp = undefined) {
    const name = nameOrPath.includes('/') ? nameOrPath.slice(nameOrPath.lastIndexOf('/') + 1) : nameOrPath;
    const stamp = knownStamp !== undefined ? knownStamp : tryFileStamp(join(this.directory, name));
    let map = this.launchesByAttachment.get(memo.attachmentId);
    if (!map) { map = new Map(); this.launchesByAttachment.set(memo.attachmentId, map); }
    map.set(memo.launchName, memo);
    if (stamp !== null) this.rootFileStamps.set(name, stamp);
    this._rootMeta.set(name, { kind: 'launchMemo', attachmentId: memo.attachmentId, launchName: memo.launchName });
  }

  recordLaunchLocation(nameOrPath, location, knownStamp = undefined) {
    const name = nameOrPath.includes('/') ? nameOrPath.slice(nameOrPath.lastIndexOf('/') + 1) : nameOrPath;
    const stamp = knownStamp !== undefined ? knownStamp : tryFileStamp(join(this.directory, name));
    this.launchLocationsById.set(location.launchId, location);
    if (stamp !== null) this.rootFileStamps.set(name, stamp);
    this._rootMeta.set(name, { kind: 'launchLocation', launchId: location.launchId });
  }

  recordWakeIntent(nameOrPath, intent, knownStamp = undefined) {
    const name = nameOrPath.includes('/') ? nameOrPath.slice(nameOrPath.lastIndexOf('/') + 1) : nameOrPath;
    const stamp = knownStamp !== undefined ? knownStamp : tryFileStamp(join(this.directory, name));
    let map = this.wakesByAttachment.get(intent.attachmentId);
    if (!map) { map = new Map(); this.wakesByAttachment.set(intent.attachmentId, map); }
    map.set(intent.key, intent);
    if (stamp !== null) this.rootFileStamps.set(name, stamp);
    this._rootMeta.set(name, { kind: 'wakeIntent', attachmentId: intent.attachmentId, key: intent.key });
  }

  allLaunchMemos() {
    this.syncIfExternalChange();
    const out = [];
    for (const map of this.launchesByAttachment.values()) {
      for (const memo of map.values()) out.push(memo);
    }
    return out;
  }

  syncIfExternalChange() {
    const stamp = tryFileStamp(this.revisionPath);
    if (stamp !== null && stamp === this.lastRevisionStamp && !this._hydrationContended) return false;

    if (this.ledger) {
      this.ledger.syncManifestTail();
    }

    let contended = false;
    const fullyMigrated = !this.ledger || this.ledger.ledgerMigrationComplete === true;
    if (fullyMigrated) {
      let names;
      try {
        names = fs.readdirSync(this.directory).filter(n => n.endsWith('.json'));
      } catch (error) {
        if (error.code === 'ENOENT') return false;
        throw error;
      }
      const currentSet = new Set(names);
      for (const existing of [...this.rootFileStamps.keys()]) {
        if (!currentSet.has(existing)) {
          this._evictRootFile(existing);
        }
      }
      for (const name of names) {
        if (name === 'participant-revision.json') continue;
        const s = tryFileStamp(join(this.directory, name));
        if (s === null) {
          this._evictRootFile(name);
          continue;
        }
        if (this.rootFileStamps.get(name) === s) continue;
        if (this._ingestRootFile(name, s) === SYNC_CONTENDED) contended = true;
      }
    } else {
      // During background migration, re-check only already-tracked root files by deterministic path (0 readdirSync).
      for (const [name, oldStamp] of [...this.rootFileStamps.entries()]) {
        const s = tryFileStamp(join(this.directory, name));
        if (s === null) {
          this._evictRootFile(name);
          continue;
        }
        if (s !== oldStamp) {
          if (this._ingestRootFile(name, s) === SYNC_CONTENDED) contended = true;
        }
      }
      // Contended files have no stamp entry yet: re-read by name or the dirty flag clears without recovering them.
      for (const name of [...this._contendedNames]) {
        const s = tryFileStamp(join(this.directory, name));
        if (s === null) { this._evictRootFile(name); continue; }
        if (this._ingestRootFile(name, s) === SYNC_CONTENDED) contended = true;
      }
    }

    if (!contended && this._contendedNames.size === 0) {
      this._hydrationContended = false;
      this.lastRevisionStamp = stamp;
    } else {
      this._hydrationContended = true; // stay dirty: next sync re-reads the contended file
    }
    return true;
  }

  /** @param {{ timeoutMs?: number, nonBlocking?: boolean, lockFile?: string, bothLocks?: boolean }} [options] */
  withLock(fn, options) {
    return mutationLock(this.lockDirectory, () => {
      if (this.indeterminate) throw new Error('reconciliation_required');
      try { return fn(); }
      catch (error) {
        if (error.message.startsWith('persistence_indeterminate')) {
          this.indeterminate = true; this.onIndeterminate?.();
        }
        throw error;
      }
    }, options);
  }

  /** @param {{ timeoutMs?: number, nonBlocking?: boolean, lockFile?: string, bothLocks?: boolean }} [options] */
  async withLockAsync(fn, options) {
    return mutationLockAsync(this.lockDirectory, () => {
      if (this.indeterminate) throw new Error('reconciliation_required');
      try { return fn(); }
      catch (error) {
        if (error?.message?.startsWith('persistence_indeterminate')) {
          this.indeterminate = true; this.onIndeterminate?.();
        }
        throw error;
      }
    }, options);
  }

  reconcile() {
    return mutationLock(this.lockDirectory, () => {
      const formats = { ownership: 'ownership', operation: 'admittedOperation', effect: 'ownerEffect',
        wake: 'wakeIntent', launch: 'launchMemo' };
      for (const name of fs.readdirSync(this.directory)) {
        const prefix = name.split('-')[0];
        let schema = formats[prefix];
        if (name === 'participant-revision.json') schema = 'participantRevision';
        if (name.startsWith('launch-location-')) schema = 'launchLocation';
        if (name.startsWith('checkpoint-')) {
          const candidate = JSON.parse(fs.readFileSync(join(this.directory, name), 'utf8'));
          schema = candidate.emptyAttachments === true ? 'emptyCheckpoint' : 'checkpoint';
        }
        if (!schema || !name.endsWith('.json')) continue;
        readState(join(this.directory, name), schema);
        const fd = fs.openSync(join(this.directory, name), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      }
      fsyncDirectory(this.directory);
      this.indeterminate = false;
      this.lastRevisionStamp = null;
      this.syncIfExternalChange();
    });
  }

  isRevisionClean() {
    if (this._hydrationContended) return false;
    const stamp = tryFileStamp(this.revisionPath);
    return stamp !== null && stamp === this.lastRevisionStamp;
  }

  bump() {
    const prevStamp = tryFileStamp(this.revisionPath);
    const wasClean = !this._hydrationContended && prevStamp !== null && prevStamp === this.lastRevisionStamp;
    const old = readState(this.revisionPath, 'participantRevision');
    replaceState(this.revisionPath, { ...old.value, revision: old.value.revision + 1 }, 'participantRevision', old);
    if (wasClean) {
      this.lastRevisionStamp = tryFileStamp(this.revisionPath);
    }
  }

  revision() {
    return readState(this.revisionPath, 'participantRevision').value.revision;
  }

  ownerPath(id) { return join(this.directory, leaf('ownership', id)); }

  owners() {
    this.syncIfExternalChange();
    return [...this.ownersById.values()];
  }

  _ownerValue(input, epoch) {
    return { schemaVersion: 1, ...input, ownerGeneration: this.generation, ownershipEpoch: epoch,
      ownerProcessIdentity: this.processIdentity, state: 'ACTIVE', handoverId: null, checkpointVersion: 1, checkpointHash: null };
  }

  async publishAttachmentLocked(input, previous, proveEnded) {
    if (previous && (previous.value.ownerGeneration === this.generation || !proveEnded?.(previous.value))) throw new Error('ownership_exists');
    const value = this._ownerValue(input, (previous?.value.ownershipEpoch ?? 0) + 1);
    const clean = this.isRevisionClean();
    const old = readState(this.revisionPath, 'participantRevision');
    let ownerPublished = false;
    try {
      await writeAttachmentState(this.ownerPath(input.attachmentId), value, 'ownership', previous);
      ownerPublished = true;
      await writeAttachmentState(this.revisionPath, { ...old.value, revision: old.value.revision + 1 }, 'participantRevision', old);
      this.recordOwner(value);
      if (clean) this.lastRevisionStamp = tryFileStamp(this.revisionPath);
      return this.token(value);
    } catch (error) {
      if (ownerPublished || error.message.startsWith('persistence_indeterminate')) {
        this.indeterminate = true;
        this.onIndeterminate?.();
      }
      throw error;
    }
  }

  _claimLocked(input) {
    if (readState(this.ownerPath(input.attachmentId), 'ownership')) throw new Error('ownership_exists');
    const value = this._ownerValue(input, 1);
    publishState(this.ownerPath(input.attachmentId), value, 'ownership');
    this.recordOwner(value);
    this.bump();
    return this.token(value);
  }

  claim(input) {
    return this.withLock(() => this._claimLocked(input));
  }

  claimAsync(input, options) {
    return this.withLockAsync(() => this._claimLocked(input), options);
  }

  token(value) {
    return Object.freeze({ attachmentId: value.attachmentId, ownerGeneration: value.ownerGeneration,
      ownershipEpoch: value.ownershipEpoch, ownerProcessIdentity: value.ownerProcessIdentity });
  }

  _rebaselineLocked(input, proveEnded) {
    const path = this.ownerPath(input.attachmentId), old = readState(path, 'ownership');
    if (!old || old.value.ownerGeneration === this.generation || !proveEnded(old.value)) throw new Error('ownership_exists');
    const value = { ...old.value, ...input, ownerGeneration: this.generation, ownershipEpoch: old.value.ownershipEpoch + 1,
      ownerProcessIdentity: this.processIdentity, state: 'ACTIVE', handoverId: null, checkpointVersion: 1, checkpointHash: null };
    replaceState(path, value, 'ownership', old);
    this.recordOwner(value);
    this.bump();
    return this.token(value);
  }

  rebaseline(input, proveEnded) {
    return this.withLock(() => this._rebaselineLocked(input, proveEnded));
  }

  rebaselineAsync(input, proveEnded, options) {
    return this.withLockAsync(() => this._rebaselineLocked(input, proveEnded), options);
  }

  assertOwner(token, states = ['ACTIVE']) {
    if (this.indeterminate) throw new Error('reconciliation_required');
    const observed = readState(this.ownerPath(token.attachmentId), 'ownership');
    if (!observed || token.ownerGeneration !== observed.value.ownerGeneration ||
        token.ownershipEpoch !== observed.value.ownershipEpoch ||
        digest(token.ownerProcessIdentity) !== digest(observed.value.ownerProcessIdentity) || !states.includes(observed.value.state)) throw new Error('ownership_fenced');
    return observed;
  }

  updateIdentity(token, presenceSessionId, expectedInstance) {
    return this.withLock(() => {
      const old = this.assertOwner(token);
      if (old.value.presenceSessionId === presenceSessionId && old.value.expectedInstance === expectedInstance) return;
      const next = { ...old.value, presenceSessionId, expectedInstance };
      replaceState(this.ownerPath(token.attachmentId), next, 'ownership', old);
      this.recordOwner(next);
      this.bump();
    });
  }

  releasePresence(token, sessionId) {
    return this.withLock(() => {
      const old = this.assertOwner(token);
      if (old.value.presenceSessionId !== sessionId) throw new Error('presence_ownership_mismatch');
      const next = { ...old.value, presenceSessionId: `pending:${token.attachmentId}` };
      replaceState(this.ownerPath(token.attachmentId), next, 'ownership', old);
      this.recordOwner(next);
      this.bump();
    }, { bothLocks: true });
  }

  freeze(token, handoverId) {
    return this.withLock(() => {
      const old = this.assertOwner(token, ['ACTIVE', 'FROZEN']);
      if (old.value.state === 'FROZEN') {
        if (old.value.handoverId !== handoverId) throw new Error('handover_conflict');
        return old.value;
      }
      const next = { ...old.value, state: 'FROZEN', handoverId };
      replaceState(this.ownerPath(token.attachmentId), next, 'ownership', old);
      this.recordOwner(next);
      this.bump();
      return next;
    }, { bothLocks: true });
  }

  checkpoint(token, snapshot) {
    return this.withLock(() => {
      const old = this.assertOwner(token, ['FROZEN']);
      validate('checkpoint', snapshot);
      if (snapshot.attachmentId !== token.attachmentId || snapshot.ownershipEpoch !== token.ownershipEpoch || snapshot.deliveredSequence > snapshot.producedSequence) throw new Error('checkpoint_binding_mismatch');
      const hash = digest(snapshot), reference = `checkpoint-${hash.slice(7)}.json`;
      if (old.value.checkpointHash && old.value.checkpointHash !== hash) throw new Error('checkpoint_conflict');
      const path = join(this.directory, reference), existing = readState(path, 'checkpoint');
      if (existing && digest(existing.value) !== hash) throw new Error('checkpoint_corrupt');
      if (!existing) publishState(path, snapshot, 'checkpoint');
      if (!old.value.checkpointHash) {
        const next = { ...old.value, checkpointHash: hash };
        replaceState(this.ownerPath(token.attachmentId), next, 'ownership', old);
        this.recordOwner(next);
        this.bump();
      }
      return { reference, checkpointHash: hash, checkpointVersion: 1, source: this.token(old.value), handoverId: old.value.handoverId };
    });
  }

  loadCheckpoint(reference, hash) {
    if (!safeRelative(reference) || reference !== `checkpoint-${hash.slice(7)}.json`) throw new Error('checkpoint_reference_invalid');
    const value = readState(join(this.directory, reference), 'checkpoint')?.value;
    if (!value || digest(value) !== hash) throw new Error('checkpoint_corrupt');
    return value;
  }

  abort(token, handoverId) {
    return this.withLock(() => {
      const old = this.assertOwner(token, ['FROZEN']);
      if (old.value.handoverId !== handoverId) throw new Error('handover_conflict');
      const next = { ...old.value, state: 'ACTIVE', handoverId: null, checkpointHash: null };
      replaceState(this.ownerPath(token.attachmentId), next, 'ownership', old);
      this.recordOwner(next);
      this.bump();
    }, { bothLocks: true });
  }

  _closeLocked(token) {
    const old = this.assertOwner(token, ['ACTIVE', 'FROZEN', 'TRANSFERRING']);
    const next = { ...old.value, state: 'CLOSED' };
    replaceState(this.ownerPath(token.attachmentId), next, 'ownership', old);
    this.recordOwner(next);
    this.bump();
  }

  close(token) {
    return this.withLock(() => this._closeLocked(token), { bothLocks: true });
  }

  closeAsync(token, options) {
    return this.withLockAsync(() => this._closeLocked(token), { ...options, bothLocks: true });
  }

  fence(token, handoverId, checkpointHash) {
    return this.withLock(() => {
      const old = this.assertOwner(token, ['FROZEN', 'TRANSFERRING']);
      if (old.value.handoverId !== handoverId || !checkpointHash || old.value.checkpointHash !== checkpointHash) throw new Error('checkpoint_binding_mismatch');
      this.loadCheckpoint(`checkpoint-${checkpointHash.slice(7)}.json`, checkpointHash);
      if (old.value.state === 'TRANSFERRING') return old.value;
      const next = { ...old.value, state: 'TRANSFERRING' };
      replaceState(this.ownerPath(token.attachmentId), next, 'ownership', old);
      this.recordOwner(next);
      this.bump();
      return next;
    }, { bothLocks: true });
  }
}

function callSettledWithUnknownEffects(op) {
  // Older call handlers recorded terminal exceptions as unknown operations.
  return op.kind === 'call' && op.state === 'unknown' && typeof op.result?.error === 'string';
}

function wakeAbandoned(op) {
  // #938: an expired inject or a finished helper with no reliable receipt
  // stays unknown but cannot re-block the drain, even on a reopened ledger.
  return op.kind === 'wake' && op.state === 'unknown' &&
    (op.result?.reason === 'inject_deadline_exceeded' || op.result?.reason === WAKE_RECEIPT_UNKNOWN);
}

export function deadOwnerSettled(op) {
  // #941: a drain already settled this operation terminally `unknown` because
  // its execution owner was proven dead at settlement time. The durable
  // settlement alone is the proof: it must never block a later drain or show
  // as a live blocker on this ledger or a reopened one, whatever liveness
  // can be decided now. The effect stays unknown, never delivered.
  return op.state === 'unknown' && op.result?.reason === 'execution_owner_dead';
}

function terminalUnknownSettlement(op) {
  // Every recognised terminal `unknown` settlement: recorded once, durable,
  // and never a live wait again. Non-terminal unknown operations are absent
  // here and keep blocking until their owner settles or is proven dead.
  return callSettledWithUnknownEffects(op) || wakeAbandoned(op) || deadOwnerSettled(op) ||
    wakeAttemptsExhausted(op);
}

function wakeAttemptsExhausted(op) {
  // #939: as #938/#941, this terminal settlement never blocks a drain, on this or a reopened ledger.
  return op.kind === 'wake' && op.state === 'unknown' && op.result?.reason === WAKE_ATTEMPTS_EXHAUSTED;
}

function settlementReasonOf(op) {
  if (typeof op.result?.reason === 'string') return op.result.reason;
  if (typeof op.result?.error === 'string') return op.result.error;
  return null;
}

// One /proc observation per distinct execution owner per probe: liveness is
// a fact about the owner at observation time, decidable or not ('unknown'
// when the frame cannot be compared), never a guess from the generation.
function executionOwnerLivenessProbe() {
  let frame;
  let frameResolved = false;
  const byOwner = new Map();
  return (executionOwner) => {
    let key;
    try { key = digest(executionOwner); } catch { return 'unknown'; }
    let liveness = byOwner.get(key);
    if (liveness === undefined) {
      if (!frameResolved) {
        frameResolved = true;
        try { frame = currentIdentity(); } catch { frame = null; }
      }
      try { liveness = frame ? ownerLiveness({ processIdentity: executionOwner }, frame) : 'unknown'; }
      catch { liveness = 'unknown'; }
      byOwner.set(key, liveness);
    }
    return liveness;
  };
}

export class OperationLedger {
  constructor(registry, options = {}) {
    this.registry = registry;
    this.directory = registry.directory;
    this.archiveDirectory = join(this.directory, 'archive');
    this.manifestPath = join(this.archiveDirectory, 'manifest.jsonl');

    // In-memory indexes (L1 r4 §4.1)
    this.activeById = new Map();
    this.retainedCompleted = new Map();
    this.archivedOperationCache = new Map();
    this.effectsByAttachment = new Map();
    this._effectFileToMeta = new Map(); // filename -> { attachmentId, isDelegation }
    this._effectsByAttBuckets = new Map(); // attachmentId -> { delegations: Map<filename, event>, regular: Map<filename, event> }
    this._opFileToId = new Map(); // filename -> operationId
    this._opOrder = new Map(); // filename -> monotonic seq
    this._effectOrder = new Map(); // filename -> monotonic seq
    this._seq = 0;

    this.archivedGenerationEnds = new Map();
    this.archivedOperations = new Map();
    this.archivedEffects = new Map();
    this.manifestReadOffset = 0;
    this.lastManifestStamp = null;
    this.manifestIno = null;
    this.manifestDev = null;

    this.ledgerMigrationComplete = false;
    this.migrationError = null;
    this._migrationStopped = false;
    this._migrationTimer = null;

    registry.ledger = this;

    // Startup sequence (L1 r4 §4.2)
    this._loadArchiveIndexesAtStartup();
    const initialNames = Array.isArray(registry._initialJsonNames)
      ? registry._initialJsonNames
      : fs.readdirSync(this.directory).filter(n => n.endsWith('.json'));

    if (options.skipAutoMigration) {
      let contended = false;
      if (initialNames.length <= SYNC_HYDRATE_FILE_CEILING) {
        contended = this._hydrateRootLedgerFiles(initialNames);
      }
      this.ledgerMigrationComplete = true;
      this._publishHydrationStamp(contended);
      return;
    }

    if (initialNames.length <= SYNC_HYDRATE_FILE_CEILING) {
      const contended = this._hydrateRootLedgerFiles(initialNames);
      if (!contended && !this.registry.readOnly) {
        this.compactBatch({ reason: 'startup-sync' });
      }
      this._publishHydrationStamp(contended);
      this.ledgerMigrationComplete = true;
    } else {
      const pendingNames = initialNames.filter(n =>
        n.startsWith('operation-') ||
        n.startsWith('effect-') ||
        GEN_END_RE.test(n) ||
        n.startsWith('checkpoint-') ||
        n.startsWith('ownership-') ||
        LAUNCH_MEMO_RE.test(n) ||
        LAUNCH_LOC_RE.test(n) ||
        n.startsWith('wake-')
      );
      this.ledgerMigrationComplete = false;
      this._scheduleBackgroundMigration(pendingNames);
    }
  }

  stopMigration() {
    this._migrationStopped = true;
    if (this._migrationTimer !== null) {
      if (this._migrationTimerKind === 'timeout') clearTimeout(this._migrationTimer);
      else clearImmediate(this._migrationTimer);
      this._migrationTimer = null;
      this._migrationTimerKind = null;
    }
  }

  _loadArchiveIndexesAtStartup() {
    // 1. Load manifest.jsonl if present
    this.syncManifestTail();
    // 2. Single startup scan of archive/batch-* filenames to catch files moved before a crash preceding manifest append (0 readState).
    let batches;
    try {
      batches = fs.readdirSync(this.archiveDirectory).filter(d => d.startsWith('batch-')).sort();
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    for (const batchDir of batches) {
      let files;
      try {
        files = fs.readdirSync(join(this.archiveDirectory, batchDir));
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        throw error;
      }
      for (const name of files) {
        if (name.startsWith('operation-') && name.endsWith('.json')) {
          this.archivedOperations.set(name, batchDir);
        } else if (name.startsWith('effect-') && name.endsWith('.json')) {
          this.archivedEffects.set(name, batchDir);
        } else {
          const m = GEN_END_RE.exec(name);
          if (m) this.archivedGenerationEnds.set(m[1], batchDir);
        }
      }
    }
  }

  _applyManifestRecord(rec) {
    if (!rec || typeof rec !== 'object') return;
    if (rec.reason === 'restore') {
      for (const name of rec.operations ?? []) this.archivedOperations.delete(name);
      for (const name of rec.effects ?? []) this.archivedEffects.delete(name);
      for (const gen of rec.generationEnds ?? []) {
        const m = GEN_END_RE.exec(gen);
        this.archivedGenerationEnds.delete(m ? m[1] : gen);
      }
      this.archivedOperationCache.clear();
      return;
    }
    const batchDir = rec.batchDir;
    if (typeof batchDir !== 'string' || !batchDir) return;
    for (const name of rec.operations ?? []) this.archivedOperations.set(name, batchDir);
    for (const name of rec.effects ?? []) this.archivedEffects.set(name, batchDir);
    for (const gen of rec.generationEnds ?? []) {
      const m = GEN_END_RE.exec(gen);
      this.archivedGenerationEnds.set(m ? m[1] : gen, batchDir);
    }
  }

  syncManifestTail() {
    let stat;
    try {
      stat = fs.lstatSync(this.manifestPath, { bigint: true });
    } catch (error) {
      if (error.code === 'ENOENT') {
        this.manifestReadOffset = 0;
        this.lastManifestStamp = null;
        this.manifestIno = null;
        this.manifestDev = null;
        return;
      }
      throw error;
    }
    const stamp = statStamp(stat);
    if (stamp === this.lastManifestStamp) return;

    const size = Number(stat.size);
    const sameFile = this.manifestDev === stat.dev && this.manifestIno === stat.ino && size >= this.manifestReadOffset;
    let offset = sameFile ? this.manifestReadOffset : 0;

    if (size > offset) {
      const len = size - offset;
      const buf = Buffer.allocUnsafe(len);
      const fd = fs.openSync(this.manifestPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      let bytesRead = 0;
      try {
        while (bytesRead < len) {
          const n = fs.readSync(fd, buf, bytesRead, len - bytesRead, offset + bytesRead);
          if (n <= 0) break;
          bytesRead += n;
        }
      } finally {
        fs.closeSync(fd);
      }
      const slice = buf.subarray(0, bytesRead);
      const lastNewline = slice.lastIndexOf(0x0a);
      if (lastNewline >= 0) {
        const text = slice.subarray(0, lastNewline).toString('utf8');
        for (const line of text.split('\n')) {
          if (!line.trim()) continue;
          try {
            this._applyManifestRecord(JSON.parse(line));
          } catch { /* ignore malformed tail */ }
        }
        offset += lastNewline + 1;
      }
    }

    this.manifestReadOffset = offset;
    this.manifestDev = stat.dev;
    this.manifestIno = stat.ino;
    this.lastManifestStamp = stamp;
  }

  _hydrateRootLedgerFiles(names) {
    let contended = false;
    for (const name of names) {
      if (name.startsWith('operation-') || name.startsWith('effect-')) {
        const s = tryFileStamp(join(this.directory, name));
        if (s !== null && this._ingestLedgerRootFile(name, s) === SYNC_CONTENDED) contended = true;
      }
    }
    return contended;
  }

  // Publish the clean stamp after hydration only when no read was contended
  // (ledger or registry); a contended read stays dirty for the next sync.
  _publishHydrationStamp(contended) {
    if (contended || this.registry._hydrationContended || this.registry._contendedNames.size > 0) {
      this.registry._hydrationContended = true;
      this.registry.lastRevisionStamp = null;
      return;
    }
    this.registry.lastRevisionStamp = tryFileStamp(this.registry.revisionPath);
  }

  _recordOperationInMemory(name, value, stamp) {
    this._opFileToId.set(name, value.operationId);
    if (!this._opOrder.has(name)) this._opOrder.set(name, ++this._seq);
    if (stamp !== null && stamp !== undefined) {
      this.registry.rootFileStamps.set(name, stamp);
    }
    if (wakeAbandoned(value) || deadOwnerSettled(value) || wakeAttemptsExhausted(value)) {
      // Terminal settlements leave the active set here, so a reopened ledger never resurrects them as blockers; the file stays readable via getOperation().
      this.activeById.delete(value.operationId);
      this.retainedCompleted.delete(value.operationId);
    } else if (value.state === 'completed') {
      this.activeById.delete(value.operationId);
      // FIFO bounded to MAX_RETAINED_TERMINAL_PER_FAMILY
      this.retainedCompleted.delete(value.operationId);
      this.retainedCompleted.set(value.operationId, value);
      while (this.retainedCompleted.size > MAX_RETAINED_TERMINAL_PER_FAMILY) {
        const oldest = this.retainedCompleted.keys().next().value;
        this.retainedCompleted.delete(oldest);
      }
    } else {
      this.retainedCompleted.delete(value.operationId);
      this.activeById.set(value.operationId, value);
    }
  }

  _syncEffectsArray(attachmentId) {
    const bucket = this._effectsByAttBuckets.get(attachmentId);
    if (!bucket || (bucket.delegations.size === 0 && bucket.regular.size === 0)) {
      this._effectsByAttBuckets.delete(attachmentId);
      this.effectsByAttachment.delete(attachmentId);
      return;
    }
    this.effectsByAttachment.set(attachmentId, [...bucket.delegations.values(), ...bucket.regular.values()]);
  }

  _recordRootEffect(name, event, stamp) {
    const order = this._effectOrder.get(name) ?? ++this._seq;
    this._effectOrder.set(name, order);
    const isDelegation = event.result?.type === 'launch-delegation';
    this._effectFileToMeta.set(name, { attachmentId: event.attachmentId, isDelegation });
    let bucket = this._effectsByAttBuckets.get(event.attachmentId);
    if (!bucket) {
      bucket = { delegations: new Map(), regular: new Map() };
      this._effectsByAttBuckets.set(event.attachmentId, bucket);
    }
    if (isDelegation) {
      bucket.delegations.delete(name);
      bucket.delegations.set(name, event);
    } else {
      bucket.regular.delete(name);
      bucket.regular.set(name, event);
      while (bucket.regular.size > MAX_EFFECTS_PER_ACTIVE_ATTACHMENT) {
        const oldest = bucket.regular.keys().next().value;
        bucket.regular.delete(oldest);
      }
    }
    if (stamp !== null && stamp !== undefined) {
      this.registry.rootFileStamps.set(name, stamp);
    }
    this._syncEffectsArray(event.attachmentId);
  }

  _ingestLedgerRootFile(name, stamp) {
    const filePath = join(this.directory, name);
    if (name.startsWith('operation-')) {
      const read = readStateToleratingSwap(filePath, 'admittedOperation', stamp);
      if (read.status === 'contended') { this.registry._contendedNames?.add(name); return SYNC_CONTENDED; }
      if (read.status === 'absent') { this._evictLedgerRootFile(name); return null; }
      this.registry._contendedNames?.delete(name);
      this._recordOperationInMemory(name, read.obs.value, read.stamp);
      return read.obs.value;
    }
    if (name.startsWith('effect-')) {
      const read = readStateToleratingSwap(filePath, 'ownerEffect', stamp);
      if (read.status === 'contended') { this.registry._contendedNames?.add(name); return SYNC_CONTENDED; }
      if (read.status === 'absent') { this._evictLedgerRootFile(name); return null; }
      this.registry._contendedNames?.delete(name);
      this._recordRootEffect(name, read.obs.value, read.stamp);
      return read.obs.value;
    }
    return null;
  }

  _evictLedgerRootFile(name) {
    this.registry._contendedNames?.delete(name);
    this._opOrder.delete(name);
    this._effectOrder.delete(name);
    const opId = this._opFileToId.get(name);
    if (opId !== undefined) {
      this._opFileToId.delete(name);
      this.activeById.delete(opId);
      this.retainedCompleted.delete(opId);
    }
    const effMeta = this._effectFileToMeta.get(name);
    if (effMeta !== undefined) {
      this._effectFileToMeta.delete(name);
      const bucket = this._effectsByAttBuckets.get(effMeta.attachmentId);
      if (bucket) {
        if (effMeta.isDelegation) bucket.delegations.delete(name);
        else bucket.regular.delete(name);
        this._syncEffectsArray(effMeta.attachmentId);
      }
    }
  }

  _cacheArchivedOperation(op) {
    this.archivedOperationCache.delete(op.operationId);
    this.archivedOperationCache.set(op.operationId, op);
    while (this.archivedOperationCache.size > ARCHIVED_OPERATION_CACHE_MAX) {
      const oldest = this.archivedOperationCache.keys().next().value;
      this.archivedOperationCache.delete(oldest);
    }
  }

  path(id) { return join(this.directory, leaf('operation', id)); }

  getOperation(operationId) {
    const clean = this.registry.isRevisionClean();
    if (clean) {
      const active = this.activeById.get(operationId);
      if (active) return active;
      const retained = this.retainedCompleted.get(operationId);
      if (retained) return retained;
      const cached = this.archivedOperationCache.get(operationId);
      if (cached) {
        this._cacheArchivedOperation(cached);
        return cached;
      }
    }
    const filename = leaf('operation', operationId);
    if (!clean || !this.ledgerMigrationComplete || this.registry.rootFileStamps.has(filename)) {
      const rootPath = join(this.directory, filename);
      const read = readStateToleratingSwap(rootPath, 'admittedOperation');
      if (read.status === 'contended') throw new StateIncarnationChangedError();
      if (read.status === 'ok') {
        if (read.obs.value.state !== 'completed' || this.ledgerMigrationComplete) {
          this._recordOperationInMemory(filename, read.obs.value, read.stamp);
        }
        return read.obs.value;
      }
    }
    if (!clean) {
      this.syncManifestTail();
      const cached = this.archivedOperationCache.get(operationId);
      if (cached) {
        this._cacheArchivedOperation(cached);
        return cached;
      }
    }
    const batchDir = this.archivedOperations.get(filename);
    if (batchDir) {
      const archPath = join(this.archiveDirectory, batchDir, filename);
      const obs = readState(archPath, 'admittedOperation');
      if (obs) {
        this._cacheArchivedOperation(obs.value);
        return obs.value;
      }
    }
    return undefined;
  }

  hasPendingForAttachment(attachmentId) {
    this.registry.syncIfExternalChange();
    for (const op of this.activeById.values()) {
      if (op.attachmentId === attachmentId && op.state !== 'completed' && !terminalUnknownSettlement(op)) return true;
    }
    return false;
  }

  pendingOperationIdsForAttachment(attachmentId) {
    this.registry.syncIfExternalChange();
    const out = [];
    for (const op of this.activeById.values()) {
      if (op.attachmentId === attachmentId && op.state !== 'completed' && !terminalUnknownSettlement(op)) out.push(op.operationId);
    }
    return out;
  }

  hasPendingCallbacks() {
    this.registry.syncIfExternalChange();
    for (const op of this.activeById.values()) {
      if (op.kind === 'callback' && op.state === 'pending') return true;
    }
    return false;
  }

  inventoryOperations() {
    this.registry.syncIfExternalChange();
    return [...this.activeById.values(), ...this.retainedCompleted.values()];
  }

  _beginLocked(token, operationId, kind) {
    this.registry.assertOwner(token);
    const gate = readWriterGate(this.registry.lockDirectory);
    const parent = currentExecution()?.operation;
    if (gate && gate !== 'OPEN') {
      if (!parent) throw new Error('store_admission_closed');
      this.assertOperation(parent);
    }
    const filename = leaf('operation', operationId);
    const path = join(this.directory, filename);
    if (readState(path, 'admittedOperation')) throw new Error('operation_exists');
    const value = { schemaVersion: 1, revision: 1, operationId, attachmentId: token.attachmentId,
      ownerGeneration: token.ownerGeneration, executionOwner: token.ownerProcessIdentity, kind, state: 'pending', result: null };
    publishState(path, value, 'admittedOperation');
    this._recordOperationInMemory(filename, value, tryFileStamp(path));
    this.registry.bump();
    return value;
  }

  begin(token, operationId, kind, options) {
    return this.registry.withLock(() => this._beginLocked(token, operationId, kind), options);
  }

  beginAsync(token, operationId, kind, options) {
    return this.registry.withLockAsync(() => this._beginLocked(token, operationId, kind), options);
  }

  assertOperation(operation) {
    if (this.registry.indeterminate) throw new Error('reconciliation_required');
    const old = readState(this.path(operation.operationId), 'admittedOperation');
    if (!old || old.value.state !== 'pending' || old.value.attachmentId !== operation.attachmentId ||
        old.value.ownerGeneration !== operation.ownerGeneration || digest(old.value.executionOwner) !== digest(operation.executionOwner) ||
        digest(old.value.executionOwner) !== digest(this.registry.processIdentity)) throw new Error('operation_fenced');
    return old;
  }

  _finishLocked(operation, result, unknown = false) {
    const opFilename = leaf('operation', operation.operationId);
    const opPath = join(this.directory, opFilename);
    const old = readState(opPath, 'admittedOperation');
    if (!old) {
      const archived = this.getOperation(operation.operationId);
      if (archived && archived.state === 'completed' &&
          archived.attachmentId === operation.attachmentId &&
          digest(archived.executionOwner) === digest(operation.executionOwner)) {
        if (digest(archived.result) !== digest(result)) throw new Error('operation_result_conflict');
        return archived;
      }
      throw new Error('operation_fenced');
    }
    if (digest(old.value.executionOwner) !== digest(operation.executionOwner) || old.value.attachmentId !== operation.attachmentId) {
      throw new Error('operation_fenced');
    }
    if (old.value.state === 'completed') {
      if (digest(old.value.result) !== digest(result)) throw new Error('operation_result_conflict');
      return old.value;
    }
    // The event is durable before completion so a crash cannot lose an owner
    // effect after its drain entry has disappeared. Delivery is reconciled.
    const event = { schemaVersion: 1, operationId: operation.operationId, attachmentId: operation.attachmentId, destination: 'current-owner', result };
    const effectName = leaf('effect', { operationId: operation.operationId, result });
    const eventPath = join(this.directory, effectName);
    const prior = readState(eventPath, 'ownerEffect');
    if (prior && digest(prior.value) !== digest(event)) throw new Error('operation_result_conflict');
    if (!prior && !this.archivedEffects.has(effectName)) {
      publishState(eventPath, event, 'ownerEffect');
      this._recordRootEffect(effectName, event, tryFileStamp(eventPath));
    }
    return this._replaceOperationLocked(opFilename, old, result, unknown);
  }

  _settleDeadUnknownLocked(op) {
    const { operationId, attachmentId, result: priorResult } = op;
    const filename = leaf('operation', operationId);
    const old = readState(join(this.directory, filename), 'admittedOperation');
    // Fence the full observation, including the owner, generation, state and revision.
    if (!old || old.value.state !== 'unknown' || old.value.result === null || old.digest !== digest(op)) {
      throw new Error('operation_fenced');
    }

    // The original result keys the effect. Publishing the settlement would duplicate it.
    const effectName = leaf('effect', { operationId, result: priorResult });
    const batch = this.archivedEffects.get(effectName);
    const effect = readState(join(this.directory, effectName), 'ownerEffect') ??
      (batch && /^batch-[^/]+$/.test(batch) && readState(join(this.archiveDirectory, batch, effectName), 'ownerEffect'));
    const expected = { schemaVersion: 1, operationId, attachmentId, destination: 'current-owner', result: priorResult };
    if (!effect || effect.digest !== digest(expected)) throw new Error('operation_result_conflict');

    const result = { state: 'unknown', reason: 'execution_owner_dead', retrySafe: false, priorResult,
      ...(priorResult?.error !== undefined ? { error: priorResult.error } : {}),
      ...(priorResult?.launchId !== undefined ? { launchId: priorResult.launchId } : {}) };
    return this._replaceOperationLocked(filename, old, result, true);
  }

  _replaceOperationLocked(opFilename, old, result, unknown) {
    const opPath = join(this.directory, opFilename);
    const next = { ...old.value, revision: old.value.revision + 1, state: unknown ? 'unknown' : 'completed', result };
    replaceState(opPath, next, 'admittedOperation', old);
    this._recordOperationInMemory(opFilename, next, tryFileStamp(opPath));
    this.registry.bump();
    return next;
  }

  finish(operation, result, unknown = false, options) {
    return this.registry.withLock(() => this._finishLocked(operation, result, unknown), options);
  }

  finishAsync(operation, result, unknown = false, options) {
    return this.registry.withLockAsync(() => this._finishLocked(operation, result, unknown), options);
  }

  // Settles an operation abandoned before its effect could be proven (a wake
  // inject stopped at its deadline). The unknown record and its owner effect
  // stay durable, but the operation leaves the active set: nothing can finish
  // it later, and a pending-looking entry under a live execution owner would
  // pin every later drain forever (#938). Same release as a proven-dead owner.
  abandonAsync(operation, result) {
    return this.registry.withLockAsync(() => {
      const settled = this._finishLocked(operation, result, true);
      this.activeById.delete(operation.operationId);
      return settled;
    });
  }

  operations() {
    this.registry.syncIfExternalChange();
    return [...this.activeById.values(), ...this.retainedCompleted.values()];
  }

  effects(attachmentId) {
    this.registry.syncIfExternalChange();
    return [...(this.effectsByAttachment.get(attachmentId) ?? [])];
  }

  publishEffect(operation, result) {
    return this.registry.withLock(() => {
      const saved = this.getOperation(operation.operationId);
      if (!saved || saved.attachmentId !== operation.attachmentId || digest(saved.executionOwner) !== digest(operation.executionOwner)) {
        throw new Error('operation_fenced');
      }
      const event = { schemaVersion: 1, operationId: operation.operationId, attachmentId: operation.attachmentId, destination: 'current-owner', result };
      const effectName = leaf('effect', { operationId: operation.operationId, result });
      if (this.archivedEffects.has(effectName)) {
        return digest(event);
      }
      const path = join(this.directory, effectName);
      const clean = this.registry.isRevisionClean();
      if ((clean && this.registry.rootFileStamps.has(effectName)) || readState(path, 'ownerEffect')) {
        return digest(event);
      }
      if (!clean) {
        this.syncManifestTail();
        if (this.archivedEffects.has(effectName)) return digest(event);
      }
      publishState(path, event, 'ownerEffect');
      this._recordRootEffect(effectName, event, tryFileStamp(path));
      this.registry.bump();
      return digest(event);
    });
  }

  drainBlockers() {
    // Status surface (#941): only live waits are blockers. Terminal unknown
    // settlements are residue, never listed. Each listed blocker carries its
    // settlement reason (null while pending) and its execution owner's
    // liveness, so an operator can tell a dead owner's residue — settled by
    // the next drain — apart from a live wait that still blocks handovers.
    const ownerLivenessOf = executionOwnerLivenessProbe();
    return [...this.activeById.values()]
      .filter(op => op.state !== 'completed' && !terminalUnknownSettlement(op))
      .map(op => {
        const ownerLiveness = ownerLivenessOf(op.executionOwner);
        const ownerDead = ownerLiveness === 'dead';
        return {
          operationId: op.operationId, attachmentId: op.attachmentId, kind: op.kind, state: op.state,
          ...(op.kind === 'brief' || op.kind === 'child' ? { tool: 'h2a_run' } : {}),
          wait: op.state === 'unknown' ? 'settlement' : op.kind === 'child' ? 'child' : 'unclassified',
          effectUnknown: op.state === 'unknown',
          settlementReason: settlementReasonOf(op),
          ownerLiveness,
          ownerDead,
          settlesAtNextDrain: ownerDead
        };
      });
  }

  _drainLocked(scope = undefined) {
    this.registry.syncIfExternalChange();
    const value = { revision: this.registry.revision(), calls: 0, children: 0, briefs: 0, callbacks: 0, effects: 0 };
    if (!this.ledgerMigrationComplete) {
      return { ...value, complete: false };
    }
    const keys = { call: 'calls', child: 'children', brief: 'briefs', callback: 'callbacks', wake: 'effects' };
    // One /proc observation per distinct execution owner and per drain.
    const executionOwnerLiveness = executionOwnerLivenessProbe();
    let settledAny = false;
    for (const op of [...this.activeById.values()]) {
      if (scope && (op.ownerGeneration !== scope.generation || digest(op.executionOwner) !== digest(scope.processIdentity))) continue;
      if (op.state === 'completed') continue;
      // A terminal unknown settlement is already durable truth (#941): it
      // never counts, whatever liveness can be decided now. This check runs
      // before the dead-owner release below so a settlement recorded under a
      // proven-dead owner cannot be resurrected by an undecidable or
      // recycled owner identity on a reopened ledger.
      if (terminalUnknownSettlement(op)) continue;
      // The generation is not a liveness proof: an operation of the current
      // generation whose execution owner is provably dead can never be
      // finished by that owner. Only a proven death releases the drain; an
      // alive or unknown owner keeps blocking it.
      if (!this.registry.readOnly && executionOwnerLiveness(op.executionOwner) === 'dead') {
        if (op.state === 'pending') {
          this._finishLocked(op, { state: 'unknown', reason: 'execution_owner_dead' }, true);
        } else {
          this._settleDeadUnknownLocked(op);
        }
        settledAny = true;
        continue;
      }
      value[keys[op.kind]]++;
      if (op.state === 'unknown' && op.kind !== 'wake') value.effects++;
    }
    if (settledAny) {
      value.revision = this.registry.revision();
    }
    return { ...value, complete: Object.entries(value).every(([k, v]) => k === 'revision' || v === 0) };
  }

  /** @param {{generation: string, processIdentity: object} | undefined} [scope] */
  drain(scope = undefined, options) {
    return this.registry.withLock(() => this._drainLocked(scope), options);
  }

  /** @param {{generation: string, processIdentity: object} | undefined} [scope] */
  drainAsync(scope = undefined, options) {
    return this.registry.withLockAsync(() => this._drainLocked(scope), options);
  }

  _readActiveTransactionContext() {
    let activeTx = null;
    try {
      const control = readState(join(this.directory, 'component-control.json'), 'componentControl')?.value;
      if (control?.activeTransaction) {
        const tx = readState(join(this.directory, control.activeTransaction), 'componentTransaction')?.value;
        if (tx && !['ABORTED', 'READY', 'STOPPED'].includes(tx.state)) activeTx = tx;
      }
    } catch { /* ignore absent/uninitialized control */ }
    let writerGate;
    try {
      writerGate = readWriterGate(this.registry.lockDirectory);
    } catch {
      writerGate = undefined;
    }
    return { activeTx, writerGate };
  }

  _inspectCandidateFile(name) {
    const filePath = join(this.directory, name);
    let stat;
    try {
      stat = fs.lstatSync(filePath, { bigint: true });
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    if (!stat.isFile() || Number(stat.uid) !== process.getuid() || (Number(stat.mode) & 0o777) !== 0o600) return null;
    const family = classifyFamily(name);
    if (!family) return null;
    let raw;
    let fd;
    try {
      fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      const opened = fs.fstatSync(fd, { bigint: true });
      if (opened.dev !== stat.dev || opened.ino !== stat.ino) return null;
      raw = JSON.parse(fs.readFileSync(fd, 'utf8'));
    } catch {
      return null;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
    let schema = null;
    if (family === 'operations') schema = 'admittedOperation';
    else if (family === 'effects') schema = 'ownerEffect';
    else if (family === 'generationEnds') schema = 'generationEnd';
    else if (family === 'ownerships') schema = 'ownership';
    else if (LAUNCH_MEMO_RE.test(name)) schema = 'launchMemo';
    else if (LAUNCH_LOC_RE.test(name)) schema = 'launchLocation';
    else if (family === 'wakes') schema = 'wakeIntent';
    else if (family === 'checkpoints') {
      schema = raw.emptyAttachments === true ? 'emptyCheckpoint' : 'checkpoint';
    }
    let value;
    try {
      value = validate(schema, raw);
    } catch {
      return null;
    }
    return {
      name,
      family,
      schema,
      dev: stat.dev,
      ino: stat.ino,
      mtimeNs: stat.mtimeNs,
      stamp: statStamp(stat),
      value
    };
  }

  _selectArchiveCandidates(inspected) {
    const { activeTx, writerGate } = this._readActiveTransactionContext();
    const activeTxCheckpoints = new Set(activeTx?.checkpointReferences ?? []);
    const activeTxSourceGen = activeTx?.source?.generation ?? null;

    const ownersByAtt = new Map(this.registry.ownersById);
    const operations = [];
    const effects = [];
    const generationEnds = [];
    const ownerships = [];
    const launchMemos = [];
    const launchLocations = new Map();
    const wakes = [];
    const checkpoints = [];

    for (const c of inspected) {
      if (c.family === 'ownerships') {
        ownersByAtt.set(c.value.attachmentId, c.value);
        ownerships.push(c);
      } else if (c.family === 'operations') operations.push(c);
      else if (c.family === 'effects') effects.push(c);
      else if (c.family === 'generationEnds') generationEnds.push(c);
      else if (c.schema === 'launchMemo') launchMemos.push(c);
      else if (c.schema === 'launchLocation') launchLocations.set(c.value.launchId, c);
      else if (c.family === 'wakes') wakes.push(c);
      else if (c.family === 'checkpoints') checkpoints.push(c);
    }

    const referencedGenerations = new Set();
    const referencedCheckpoints = new Set(activeTxCheckpoints);
    for (const owner of ownersByAtt.values()) {
      if (owner.state !== 'CLOSED') {
        referencedGenerations.add(owner.ownerGeneration);
        if (owner.checkpointHash) referencedCheckpoints.add(`checkpoint-${owner.checkpointHash.slice(7)}.json`);
      }
    }

    const pendingOpIds = new Set();
    const pendingAttachments = new Set();
    for (const op of this.activeById.values()) {
      if (op.state !== 'completed') {
        pendingOpIds.add(op.operationId);
        pendingAttachments.add(op.attachmentId);
      }
    }
    for (const c of operations) {
      if (c.value.state !== 'completed') {
        pendingOpIds.add(c.value.operationId);
        pendingAttachments.add(c.value.attachmentId);
      }
    }

    const fifoCompare = (orderMap) => (a, b) => {
      const oa = orderMap.get(a.name);
      const ob = orderMap.get(b.name);
      if (oa !== undefined && ob !== undefined && oa !== ob) return oa - ob;
      const mt = compareBigInt(a.mtimeNs, b.mtimeNs);
      if (mt !== 0) return mt;
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    };

    const selected = [];
    const selectedNames = new Set();
    const addCandidate = (c) => {
      if (selectedNames.has(c.name)) return;
      selectedNames.add(c.name);
      selected.push(c);
    };

    // 1. operation-<sha>.json (§3.2)
    const currentGenCompletedOps = [];
    for (const c of operations) {
      if (c.value.state === 'pending' || c.value.state === 'unknown') continue;
      if (c.value.ownerGeneration !== this.registry.generation) {
        if (activeTxSourceGen && c.value.ownerGeneration === activeTxSourceGen) continue;
        addCandidate(c);
      } else {
        const owner = ownersByAtt.get(c.value.attachmentId);
        if (owner && (owner.state === 'FROZEN' || owner.state === 'TRANSFERRING')) continue;
        currentGenCompletedOps.push(c);
      }
    }
    if (currentGenCompletedOps.length > MAX_RETAINED_TERMINAL_PER_FAMILY) {
      currentGenCompletedOps.sort(fifoCompare(this._opOrder));
      const excess = currentGenCompletedOps.length - MAX_RETAINED_TERMINAL_PER_FAMILY;
      for (let i = 0; i < excess; i++) addCandidate(currentGenCompletedOps[i]);
    }

    // 2. effect-<sha>.json (§3.2)
    const activeAttachmentEffects = new Map();
    for (const c of effects) {
      if (pendingOpIds.has(c.value.operationId)) continue;
      const owner = ownersByAtt.get(c.value.attachmentId);
      if (!owner || owner.state === 'CLOSED' ||
          (owner.ownerGeneration !== this.registry.generation && owner.state !== 'TRANSFERRING' && owner.state !== 'FROZEN')) {
        addCandidate(c);
      } else if (owner.state === 'ACTIVE' && writerGate !== 'BARRIER') {
        if (c.value.result?.type === 'launch-delegation') continue; // 100% preserved
        let arr = activeAttachmentEffects.get(c.value.attachmentId);
        if (!arr) { arr = []; activeAttachmentEffects.set(c.value.attachmentId, arr); }
        arr.push(c);
      }
    }
    for (const arr of activeAttachmentEffects.values()) {
      if (arr.length > MAX_EFFECTS_PER_ACTIVE_ATTACHMENT) {
        arr.sort(fifoCompare(this._effectOrder));
        const excess = arr.length - MAX_EFFECTS_PER_ACTIVE_ATTACHMENT;
        for (let i = 0; i < excess; i++) addCandidate(arr[i]);
      }
    }

    // 3. generation-end-<uuid>.json (§3.2)
    const eligibleGenEnds = generationEnds.filter(c => !referencedGenerations.has(c.value.generation));
    if (eligibleGenEnds.length > MAX_RETAINED_TERMINAL_PER_FAMILY) {
      eligibleGenEnds.sort((a, b) => {
        const ea = a.value.endedAt ?? 0;
        const eb = b.value.endedAt ?? 0;
        if (ea !== eb) return ea - eb;
        const mt = compareBigInt(a.mtimeNs, b.mtimeNs);
        if (mt !== 0) return mt;
        return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
      });
      const excess = eligibleGenEnds.length - MAX_RETAINED_TERMINAL_PER_FAMILY;
      for (let i = 0; i < excess; i++) addCandidate(eligibleGenEnds[i]);
    }

    // 4. ownership-<sha>.json (§3.2)
    const closedOwners = ownerships.filter(c => c.value.state === 'CLOSED' && !pendingAttachments.has(c.value.attachmentId));
    if (closedOwners.length > MAX_RETAINED_TERMINAL_PER_FAMILY) {
      closedOwners.sort((a, b) => {
        const mt = compareBigInt(a.mtimeNs, b.mtimeNs);
        if (mt !== 0) return mt;
        return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
      });
      const excess = closedOwners.length - MAX_RETAINED_TERMINAL_PER_FAMILY;
      for (let i = 0; i < excess; i++) addCandidate(closedOwners[i]);
    }

    // 5. launch-<sha>.json and launch-location-<uuid>.json (§3.2)
    const activeLaunchesByAtt = new Map();
    const seenLaunchIds = new Set();
    for (const c of launchMemos) {
      const { launchId, state } = c.value;
      seenLaunchIds.add(launchId);
      // The terminal memo is durable before its admissions close. Keep it
      // available for reconciliation if a writer stopped in that window.
      if (state !== 'completed' || pendingOpIds.has(`${launchId}:child`) || pendingOpIds.has(`${launchId}:brief`)) continue;
      const owner = ownersByAtt.get(c.value.attachmentId);
      if (!owner || owner.state === 'CLOSED') {
        addCandidate(c);
        const loc = launchLocations.get(launchId);
        if (loc) addCandidate(loc);
      } else {
        let arr = activeLaunchesByAtt.get(c.value.attachmentId);
        if (!arr) { arr = []; activeLaunchesByAtt.set(c.value.attachmentId, arr); }
        arr.push(c);
      }
    }
    for (const arr of activeLaunchesByAtt.values()) {
      if (arr.length > MAX_RETAINED_TERMINAL_PER_FAMILY) {
        arr.sort((a, b) => {
          const mt = compareBigInt(a.mtimeNs, b.mtimeNs);
          if (mt !== 0) return mt;
          return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
        });
        const excess = arr.length - MAX_RETAINED_TERMINAL_PER_FAMILY;
        for (let i = 0; i < excess; i++) {
          addCandidate(arr[i]);
          const loc = launchLocations.get(arr[i].value.launchId);
          if (loc) addCandidate(loc);
        }
      }
    }
    for (const [launchId, loc] of launchLocations.entries()) {
      if (seenLaunchIds.has(launchId)) continue;
      const owner = ownersByAtt.get(loc.value.attachmentId);
      if (!owner || owner.state === 'CLOSED') addCandidate(loc);
    }

    // 6. wake-<sha>.json (§3.2)
    const activeWakesByAtt = new Map();
    for (const c of wakes) {
      if (c.value.state === 'intent' || c.value.state === 'unknown') continue;
      const owner = ownersByAtt.get(c.value.attachmentId);
      if (!owner || owner.state === 'CLOSED') {
        addCandidate(c);
      } else {
        let arr = activeWakesByAtt.get(c.value.attachmentId);
        if (!arr) { arr = []; activeWakesByAtt.set(c.value.attachmentId, arr); }
        arr.push(c);
      }
    }
    for (const arr of activeWakesByAtt.values()) {
      if (arr.length > MAX_RETAINED_TERMINAL_PER_FAMILY) {
        arr.sort((a, b) => {
          const mt = compareBigInt(a.mtimeNs, b.mtimeNs);
          if (mt !== 0) return mt;
          return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
        });
        const excess = arr.length - MAX_RETAINED_TERMINAL_PER_FAMILY;
        for (let i = 0; i < excess; i++) addCandidate(arr[i]);
      }
    }

    // 7. checkpoint-<sha>.json (§3.2)
    const eligibleCheckpoints = checkpoints.filter(c => !referencedCheckpoints.has(c.name));
    if (eligibleCheckpoints.length > MAX_RETAINED_TERMINAL_PER_FAMILY) {
      eligibleCheckpoints.sort((a, b) => {
        const mt = compareBigInt(a.mtimeNs, b.mtimeNs);
        if (mt !== 0) return mt;
        return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
      });
      const excess = eligibleCheckpoints.length - MAX_RETAINED_TERMINAL_PER_FAMILY;
      for (let i = 0; i < excess; i++) addCandidate(eligibleCheckpoints[i]);
    }

    return selected;
  }

  _commitArchiveSubLotBody(subLot, reason, batchName, batchPath, moved) {
    let movedCount = 0;
    // 1. Sync external state once, revalidate (dev, ino) & eligibility under lock, then renameSync each validated file.
    this.registry.syncIfExternalChange();
    const { activeTx, writerGate } = this._readActiveTransactionContext();
    const activeTxCheckpoints = new Set(activeTx?.checkpointReferences ?? []);
    const activeTxSourceGen = activeTx?.source?.generation ?? null;
    const referencedGenerations = new Set();
    const referencedCheckpoints = new Set(activeTxCheckpoints);
    for (const owner of this.registry.ownersById.values()) {
      if (owner.state !== 'CLOSED') {
        referencedGenerations.add(owner.ownerGeneration);
        if (owner.checkpointHash) referencedCheckpoints.add(`checkpoint-${owner.checkpointHash.slice(7)}.json`);
      }
    }
    const pendingAttachments = new Set();
    for (const op of this.activeById.values()) {
      if (op.state !== 'completed') pendingAttachments.add(op.attachmentId);
    }

    for (const cand of subLot) {
      const srcPath = join(this.directory, cand.name);
      let stat;
      try {
        stat = fs.lstatSync(srcPath, { bigint: true });
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        throw error;
      }
      if (stat.dev !== cand.dev || stat.ino !== cand.ino) {
        // Concurrent replaceState or deletion — skip immediately (B-02).
        continue;
      }
      if (cand.family === 'operations') {
        if (cand.value.state === 'pending' || cand.value.state === 'unknown') continue;
        if (this.activeById.has(cand.value.operationId)) continue;
        if (cand.value.ownerGeneration !== this.registry.generation) {
          if (activeTxSourceGen && cand.value.ownerGeneration === activeTxSourceGen) continue;
        } else {
          const owner = this.registry.ownersById.get(cand.value.attachmentId);
          if (owner && (owner.state === 'FROZEN' || owner.state === 'TRANSFERRING')) continue;
        }
      } else if (cand.family === 'effects') {
        if (this.activeById.has(cand.value.operationId)) continue;
        const owner = this.registry.ownersById.get(cand.value.attachmentId);
        if (owner && owner.state !== 'CLOSED') {
          if (owner.state === 'FROZEN' || owner.state === 'TRANSFERRING') continue;
          if (owner.ownerGeneration === this.registry.generation && owner.state === 'ACTIVE') {
            if (writerGate === 'BARRIER') continue;
            if (cand.value.result?.type === 'launch-delegation') continue;
          }
        }
      } else if (cand.family === 'generationEnds') {
        if (referencedGenerations.has(cand.value.generation)) continue;
      } else if (cand.family === 'ownerships') {
        if (cand.value.state !== 'CLOSED' || pendingAttachments.has(cand.value.attachmentId)) continue;
      } else if (cand.family === 'checkpoints') {
        if (referencedCheckpoints.has(cand.name)) continue;
      } else if (cand.family === 'launches') {
        const { launchId, state } = cand.value;
        if (this.activeById.has(`${launchId}:child`) || this.activeById.has(`${launchId}:brief`)) continue;
        if (cand.schema === 'launchMemo' && state !== 'completed') continue;
      } else if (cand.family === 'wakes') {
        if (cand.value.state === 'intent' || cand.value.state === 'unknown') continue;
      }

      const dstPath = join(batchPath, cand.name);
      fs.renameSync(srcPath, dstPath);
      movedCount++;
      if (cand.family === 'generationEnds') {
        moved.generationEnds.push(cand.value.generation);
        this.archivedGenerationEnds.set(cand.value.generation, batchName);
      } else {
        moved[cand.family].push(cand.name);
        if (cand.family === 'operations') this.archivedOperations.set(cand.name, batchName);
        else if (cand.family === 'effects') this.archivedEffects.set(cand.name, batchName);
      }
      this.registry._evictRootFile(cand.name);
    }

    if (movedCount === 0) return;

    // 2. fsyncSync(batchDirFd) then fsyncSync(stateDirFd)
    fsyncDirectory(batchPath);
    fsyncDirectory(this.directory);

    // 3. Append canonical manifest line + fsyncSync(manifestFd)
    const record = {
      archivedAt: new Date().toISOString(),
      reason,
      generation: this.registry.generation,
      batchDir: batchName,
      ...moved
    };
    const line = Buffer.concat([canonicalBytes(record), Buffer.from('\n')]);
    const mfd = fs.openSync(this.manifestPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW, 0o600);
    try {
      fs.writeFileSync(mfd, line);
      fs.fsyncSync(mfd);
    } finally {
      fs.closeSync(mfd);
    }
    const mStat = fs.lstatSync(this.manifestPath, { bigint: true });
    this.manifestReadOffset = Number(mStat.size);
    this.manifestDev = mStat.dev;
    this.manifestIno = mStat.ino;
    this.lastManifestStamp = statStamp(mStat);

    // 4. Bump participant-revision.json
    this.registry.bump();
  }

  _commitArchiveSubLot(subLot, reason, batchName) {
    const moved = {
      operations: [],
      effects: [],
      generationEnds: [],
      ownerships: [],
      launches: [],
      wakes: [],
      checkpoints: []
    };
    if (subLot.length === 0) return moved;

    fs.mkdirSync(this.archiveDirectory, { recursive: true, mode: 0o700 });
    const batchPath = join(this.archiveDirectory, batchName);
    fs.mkdirSync(batchPath, { recursive: true, mode: 0o700 });

    this.registry.withLock(() => this._commitArchiveSubLotBody(subLot, reason, batchName, batchPath, moved));
    return moved;
  }

  async _commitArchiveSubLotAsync(subLot, reason, batchName, options, wrapSync = undefined) {
    const moved = {
      operations: [],
      effects: [],
      generationEnds: [],
      ownerships: [],
      launches: [],
      wakes: [],
      checkpoints: []
    };
    if (subLot.length === 0) return moved;

    const batchPath = join(this.archiveDirectory, batchName);
    const runBody = () => {
      fs.mkdirSync(this.archiveDirectory, { recursive: true, mode: 0o700 });
      fs.mkdirSync(batchPath, { recursive: true, mode: 0o700 });
      return this._commitArchiveSubLotBody(subLot, reason, batchName, batchPath, moved);
    };
    const run = typeof wrapSync === 'function' ? () => wrapSync(runBody) : runBody;
    if (this.registry.withLock !== OwnershipRegistry.prototype.withLock) {
      await this.registry.withLock(run, options);
    } else {
      await this.registry.withLockAsync(run, options);
    }
    return moved;
  }

  compactBatch(options = {}) {
    const dryRun = Boolean(options.dryRun);
    const reason = options.reason ?? 'compact';
    let names;
    try {
      names = fs.readdirSync(this.directory).filter(n => n.endsWith('.json') && classifyFamily(n) !== null);
    } catch (error) {
      if (error.code === 'ENOENT') {
        return {
          dryRun,
          archived: { operations: 0, effects: 0, generationEnds: 0, ownerships: 0, launches: 0, wakes: 0, checkpoints: 0 },
          totalArchived: 0
        };
      }
      throw error;
    }

    const inspected = [];
    for (const name of names) {
      const c = this._inspectCandidateFile(name);
      if (c) inspected.push(c);
    }
    const candidates = this._selectArchiveCandidates(inspected);
    const counts = { operations: 0, effects: 0, generationEnds: 0, ownerships: 0, launches: 0, wakes: 0, checkpoints: 0 };

    if (dryRun) {
      for (const c of candidates) counts[c.family]++;
      const totalArchived = Object.values(counts).reduce((a, b) => a + b, 0);
      return { dryRun: true, archived: counts, totalArchived };
    }

    const batchName = utcBatchDirName();
    for (let i = 0; i < candidates.length; i += COMPACTION_COMMIT_BATCH_SIZE) {
      const subLot = candidates.slice(i, i + COMPACTION_COMMIT_BATCH_SIZE);
      const moved = this._commitArchiveSubLot(subLot, reason, batchName);
      for (const k of Object.keys(counts)) counts[k] += moved[k].length;
    }
    const totalArchived = Object.values(counts).reduce((a, b) => a + b, 0);
    return { dryRun: false, archived: counts, totalArchived };
  }

  _scheduleBackgroundMigration(pendingNames) {
    let scanIndex = 0;
    const inspected = [];
    let archiveQueue = null;
    let commitIndex = 0;
    let transientRetries = 0;
    const batchName = utcBatchDirName();

    const scheduleNext = (delayMs = null) => {
      if (this._migrationStopped) return;
      if (delayMs !== null) {
        this._migrationTimerKind = 'timeout';
        this._migrationTimer = setTimeout(step, delayMs);
        this._migrationTimer.unref?.();
      } else {
        this._migrationTimerKind = 'immediate';
        this._migrationTimer = setImmediate(step);
      }
    };

    const runMeasuredSlice = (phase, getItems, yieldedAfter, fn) => {
      const startWall = performance.now();
      const startCpu = readThreadCpuUsage();
      try {
        return fn();
      } finally {
        const wallMs = Math.max(0, performance.now() - startWall);
        const deltaCpu = readThreadCpuUsage(startCpu);
        const cpuMs = Math.max(0, (deltaCpu.user + deltaCpu.system) / 1_000);
        performance.measure(MIGRATION_SLICE_MEASURE_NAME, {
          start: startWall,
          duration: wallMs,
          detail: {
            directory: this.directory,
            phase,
            items: getItems(),
            cpuMs,
            yieldedAfter
          }
        });
        performance.clearMeasures(MIGRATION_SLICE_MEASURE_NAME);
      }
    };

    const step = async () => {
      this._migrationTimer = null;
      this._migrationTimerKind = null;
      if (this._migrationStopped) return;

      try {
        // Phase 1: outside-lock inspection in slices of <= 100 files and <= 8 ms
        if (scanIndex < pendingNames.length) {
          let processed = 0;
          runMeasuredSlice('scan', () => processed, true, () => {
            const sliceStart = performance.now();
            while (scanIndex < pendingNames.length && processed < MIGRATION_SCAN_BATCH_SIZE) {
              const name = pendingNames[scanIndex];
              const c = this._inspectCandidateFile(name);
              scanIndex++;
              if (c) {
                inspected.push(c);
                if (c.family === 'operations' && c.value.state !== 'completed') {
                  // Insert pending/unknown immediately unless a newer revision is already in memory.
                  const existing = this.activeById.get(c.value.operationId);
                  if (!existing || c.value.revision > existing.revision) {
                    this._recordOperationInMemory(c.name, c.value, c.stamp);
                  }
                }
              }
              processed++;
              if (performance.now() - sliceStart >= MIGRATION_MAX_SLICE_MS) break;
            }
          });
          transientRetries = 0;
          scheduleNext(1);
          return;
        }

        // Transition: select archive candidates once inspection completes, then yield before lock commits.
        if (archiveQueue === null) {
          runMeasuredSlice('select', () => inspected.length, true, () => {
            archiveQueue = this._selectArchiveCandidates(inspected);
            // Hydrate retained root operations & effects into memory so active/retained indexes are complete.
            const selectedNames = new Set(archiveQueue.map(c => c.name));
            for (const c of inspected) {
              if (selectedNames.has(c.name)) continue;
              if (c.family === 'operations') {
                const existing = this.activeById.get(c.value.operationId) ?? this.retainedCompleted.get(c.value.operationId);
                if (!existing || c.value.revision >= existing.revision) {
                  this._recordOperationInMemory(c.name, c.value, c.stamp);
                }
              } else if (c.family === 'effects') {
                if (!this._effectFileToMeta.has(c.name)) {
                  this._recordRootEffect(c.name, c.value, c.stamp);
                }
              }
            }
          });
          transientRetries = 0;
          scheduleNext(1);
          return;
        }

        // Phase 2: commit archive sub-lots under async lock, yielding with a 1 ms timer so
        // foreground HTTP I/O (ping/initialize) and writer lock acquisitions never starve behind migration.
        if (commitIndex < archiveQueue.length) {
          const subLot = archiveQueue.slice(commitIndex, commitIndex + MIGRATION_COMMIT_BATCH_SIZE);
          await this._commitArchiveSubLotAsync(
            subLot,
            'startup-migration',
            batchName,
            undefined,
            run => runMeasuredSlice('commit', () => subLot.length, true, run)
          );
          if (this._migrationStopped) return;
          commitIndex += subLot.length;
          transientRetries = 0;
          scheduleNext(1);
          return;
        }

        // Finalize: sync root stamps and flip ledgerMigrationComplete = true only if final sync succeeds.
        runMeasuredSlice('finalize', () => this.registry.rootFileStamps.size, false, () => {
          this.registry.lastRevisionStamp = null;
          this.ledgerMigrationComplete = true;
          try {
            this.registry.syncIfExternalChange();
          } catch (syncError) {
            this.ledgerMigrationComplete = false;
            throw syncError;
          }
          this.migrationError = null;
        });
      } catch (error) {
        if (this._migrationStopped || error?.code === 'ENOENT') return;
        if (isTransientMigrationError(error) && transientRetries < MIGRATION_MAX_TRANSIENT_RETRIES) {
          transientRetries++;
          const delayMs = Math.min(
            MIGRATION_RETRY_MAX_DELAY_MS,
            MIGRATION_RETRY_BASE_DELAY_MS * (2 ** (transientRetries - 1))
          );
          scheduleNext(delayMs);
          return;
        }
        // Never flip ledgerMigrationComplete to true on error (PR-02); leave incomplete and log.
        this.migrationError = error;
        process.stderr.write(`h2a handover: background_migration_failed: ${error instanceof Error ? error.message : String(error)}\n`);
      }
    };

    scheduleNext(null);
  }

  restoreArchive() {
    let batches;
    try {
      batches = fs.readdirSync(this.archiveDirectory).filter(d => d.startsWith('batch-')).sort();
    } catch (error) {
      if (error.code === 'ENOENT') {
        return { restored: 0, skippedIdentical: 0, conflictCount: 0, conflicts: [] };
      }
      throw error;
    }

    const items = [];
    for (const batchName of batches) {
      const batchPath = join(this.archiveDirectory, batchName);
      let files;
      try {
        files = fs.readdirSync(batchPath).filter(f => f.endsWith('.json')).sort();
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        throw error;
      }
      for (const fileName of files) {
        items.push({ batchName, batchPath, fileName, srcPath: join(batchPath, fileName) });
      }
    }

    let restored = 0;
    let skippedIdentical = 0;
    const conflicts = [];

    for (let i = 0; i < items.length; i += COMPACTION_COMMIT_BATCH_SIZE) {
      const subLot = items.slice(i, i + COMPACTION_COMMIT_BATCH_SIZE);
      this.registry.withLock(() => {
        this.registry.syncIfExternalChange();
        const moved = {
          operations: [],
          effects: [],
          generationEnds: [],
          ownerships: [],
          launches: [],
          wakes: [],
          checkpoints: []
        };
        const touchedBatches = new Set();
        let movedCount = 0;

        for (const item of subLot) {
          let srcStat;
          try {
            srcStat = fs.lstatSync(item.srcPath);
          } catch (error) {
            if (error.code === 'ENOENT') continue;
            throw error;
          }
          if (!srcStat.isFile()) continue;
          const dstPath = join(this.directory, item.fileName);
          let dstExists = false;
          try {
            fs.lstatSync(dstPath);
            dstExists = true;
          } catch (error) {
            if (error.code !== 'ENOENT') throw error;
          }

          if (!dstExists) {
            fs.renameSync(item.srcPath, dstPath);
            restored++;
            movedCount++;
            touchedBatches.add(item.batchPath);
            const family = classifyFamily(item.fileName);
            if (family === 'generationEnds') {
              const m = GEN_END_RE.exec(item.fileName);
              const gen = m ? m[1] : item.fileName;
              moved.generationEnds.push(gen);
              this.archivedGenerationEnds.delete(gen);
            } else if (family) {
              moved[family].push(item.fileName);
              if (family === 'operations') this.archivedOperations.delete(item.fileName);
              else if (family === 'effects') this.archivedEffects.delete(item.fileName);
            }
          } else {
            const srcDigest = digest(JSON.parse(fs.readFileSync(item.srcPath, 'utf8')));
            const dstDigest = digest(JSON.parse(fs.readFileSync(dstPath, 'utf8')));
            if (srcDigest === dstDigest) {
              skippedIdentical++;
            } else {
              conflicts.push(item.fileName);
            }
          }
        }

        if (movedCount > 0) {
          fsyncDirectory(this.directory);
          for (const bp of touchedBatches) fsyncDirectory(bp);

          const record = {
            archivedAt: new Date().toISOString(),
            reason: 'restore',
            generation: this.registry.generation,
            batchDir: null,
            ...moved
          };
          const line = Buffer.concat([canonicalBytes(record), Buffer.from('\n')]);
          const mfd = fs.openSync(this.manifestPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW, 0o600);
          try {
            fs.writeFileSync(mfd, line);
            fs.fsyncSync(mfd);
          } finally {
            fs.closeSync(mfd);
          }
          const mStat = fs.lstatSync(this.manifestPath, { bigint: true });
          this.manifestReadOffset = Number(mStat.size);
          this.manifestDev = mStat.dev;
          this.manifestIno = mStat.ino;
          this.lastManifestStamp = statStamp(mStat);
          this.archivedOperationCache.clear();
          this.registry.bump();
        }
      });
    }

    if (restored > 0) {
      this.registry.lastRevisionStamp = null;
      this.registry.syncIfExternalChange();
    }

    return {
      restored,
      skippedIdentical,
      conflictCount: conflicts.length,
      conflicts
    };
  }
}
