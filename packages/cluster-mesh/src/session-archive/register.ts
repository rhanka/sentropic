// Phase A offline registration (DESIGN-r4-clean section 4.3): validate the
// operator manifest, hash retained local archives with bounded streaming,
// compare every operator value that is already registered, persist
// ADOPTION_PENDING plus the deletion-ineligibility hold. This module performs
// zero remote operations: it imports no network or storage client and never
// calls the remote-client boundary.
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { SessionArchiveConflictError, SessionArchiveLedgerError, SessionArchiveManifestError } from './errors.js';
import { archiveRowSnapshot, assertPreparedWrites, effectiveEntry, immutableArchiveData, type ArchiveBatch, type ArchiveWrite, type IssuedPreparation } from './archive-writes.js';
import { bindingOf, canonicalLedgerLocation, holdLedgerHandles, releaseLedgerHandles, type LedgerHandles } from './ledger-files.js';
import { assertConfinedLocalPath, absentLocalEvidence, confinementContext, observeLocalFile, type HashedObservation } from './local-hash.js';
import { legacyArchiveId, openSessionArchiveLedger, openSessionArchiveLedgerForRead, type ArchiveRow, type SessionArchiveLedger } from './ledger.js';
import { assertConsistentDigestPair, assertValidLegacyAdoptionManifest, canonicalLegacyAdoptionManifest, type LegacyAdoptionEntry, type LegacyAdoptionManifest } from './manifest.js';
import { archiveReportFromRow, deriveCompleteness, discrepanciesOf, evidenceLevelsOf, missingFieldsOf, reportFor, type ArchiveReport, type RegisterReport } from './register-report.js';


export interface SessionArchiveRegistrationInput {
  readonly manifest: LegacyAdoptionManifest;
  /** Operator-configured root holding the retained archives (MAJOR 12). */
  readonly retainedRoot?: string;
  /** Ledger state directory: never evidence, and never written by a plan. */
  readonly stateDir?: string;
  readonly now?: () => string;
}

const ISSUED_BATCHES = new WeakMap<ArchiveBatch, IssuedPreparation>();

/** The ledger can verify issuance by identity without being able to mint it. */
export const assertArchivePreparation = (batch: ArchiveBatch): IssuedPreparation => {
  const issued = ISSUED_BATCHES.get(batch);
  if (issued === undefined) {
    throw new SessionArchiveLedgerError('an archive write batch must be issued by preparation, never constructed by hand');
  }
  return issued;
};

/** A primary failure and its cleanup failure, reported together so neither
 * masks the other (N12-6). */
const withCleanupFailure = (primary: unknown, cleanup: unknown): SessionArchiveLedgerError =>
  new SessionArchiveLedgerError(`${String(primary)}; cleanup also failed: ${String(cleanup)}`);

const manifestDigestOf = (manifest: LegacyAdoptionManifest): string =>
  createHash('sha256').update(canonicalLegacyAdoptionManifest(manifest)).digest('hex');

const forbiddenDirs = (input: SessionArchiveRegistrationInput): string[] =>
  (input.stateDir === undefined || input.stateDir === '' ? [] : [input.stateDir]);

/**
 * Local evidence is re-observed on every pass: a stored observation is never
 * reused, so a changed or removed archive cannot keep stale evidence (MAJOR
 * 11).
 */
const observeLocal = async (path: string | null, input: SessionArchiveRegistrationInput, now: string, preparation?: object): Promise<HashedObservation> => {
  if (path === null) return { observation: null, missing: false, provenance: absentLocalEvidence() };
  if (input.retainedRoot === undefined) {
    throw new SessionArchiveManifestError(`entries[].local.path requires a retained archive root to confine the read: ${path}`);
  }
  return observeLocalFile(path, now, { root: input.retainedRoot, forbid: forbiddenDirs(input), preparation });
};

/**
 * Refuse an unusable local path before the ledger exists: a manifest naming a
 * file outside the retained root, a dotfile or a symlink must not create state.
 */
const assertLocalEvidence = async (manifest: LegacyAdoptionManifest, input: SessionArchiveRegistrationInput): Promise<void> => {
  for (const entry of manifest.entries) {
    const path = entry.local.path;
    if (path === null) continue;
    if (input.retainedRoot === undefined) {
      throw new SessionArchiveManifestError(`entries[].local.path requires a retained archive root to confine the read: ${path}`);
    }
    await assertConfinedLocalPath(path, { root: input.retainedRoot, forbid: forbiddenDirs(input) });
  }
};

const conflictIfBoth = (objectKey: string, field: string, incoming: string | number | null, stored: string | number | null): void => {
  if (incoming !== null && stored !== null && incoming !== stored) {
    throw new SessionArchiveConflictError(`${objectKey} field ${field} differs from the registered receipt`);
  }
};

/**
 * Every receipt field is compared: `etag`, `retentionMode` and
 * `retentionUntil` included, so a COMPLIANCE to GOVERNANCE downgrade or a
 * shortened retention is refused instead of overwritten (MAJOR 6).
 */
const assertSameReceipt = (incoming: LegacyAdoptionEntry, stored: LegacyAdoptionEntry): void => {
  const key = incoming.objectKey;
  conflictIfBoth(key, 'versionId', incoming.remoteReceipt.versionId, stored.remoteReceipt.versionId);
  conflictIfBoth(key, 'etag', incoming.remoteReceipt.etag, stored.remoteReceipt.etag);
  conflictIfBoth(key, 'ciphertextSizeBytes', incoming.remoteReceipt.ciphertextSizeBytes, stored.remoteReceipt.ciphertextSizeBytes);
  conflictIfBoth(key, 'ciphertextSha256', incoming.remoteReceipt.ciphertextSha256, stored.remoteReceipt.ciphertextSha256);
  conflictIfBoth(key, 'ciphertextSha256Excerpt', incoming.remoteReceipt.ciphertextSha256Excerpt, stored.remoteReceipt.ciphertextSha256Excerpt);
  conflictIfBoth(key, 'retentionMode', incoming.remoteReceipt.retentionMode, stored.remoteReceipt.retentionMode);
  conflictIfBoth(key, 'retentionUntil', incoming.remoteReceipt.retentionUntil, stored.remoteReceipt.retentionUntil);
  conflictIfBoth(key, 'compressedSizeBytes', incoming.plaintext.compressedSizeBytes, stored.plaintext.compressedSizeBytes);
  conflictIfBoth(key, 'compressedSha256', incoming.plaintext.compressedSha256, stored.plaintext.compressedSha256);
  conflictIfBoth(key, 'compressedSha256Excerpt', incoming.plaintext.compressedSha256Excerpt, stored.plaintext.compressedSha256Excerpt);
  conflictIfBoth(key, 'kid', incoming.crypto.kid, stored.crypto.kid);
};

/**
 * Merging two evidence sources can create a digest pair neither source had, so
 * the merged pair is validated again before it is persisted (N3).
 */
const assertMergedDigests = (effective: LegacyAdoptionEntry): void => {
  try {
    assertConsistentDigestPair(effective.remoteReceipt.ciphertextSha256, effective.remoteReceipt.ciphertextSha256Excerpt,
      `${effective.objectKey} remoteReceipt.ciphertextSha256`);
    assertConsistentDigestPair(effective.plaintext.compressedSha256, effective.plaintext.compressedSha256Excerpt,
      `${effective.objectKey} plaintext.compressedSha256`);
  } catch (error) {
    // The incoming manifest is valid on its own; the contradiction only exists
    // against what is already registered.
    throw error instanceof SessionArchiveManifestError
      ? new SessionArchiveConflictError(`${effective.objectKey} merged digest pair contradicts the registered receipt: ${error.message}`)
      : error;
  }
};

/** Read-only assessment: validates and hashes, writes nothing. */
export const planLegacyRegistration = async (input: SessionArchiveRegistrationInput): Promise<RegisterReport> => {
  const now = input.now ?? (() => new Date().toISOString());
  const manifest = assertValidLegacyAdoptionManifest(input.manifest);
  await assertLocalEvidence(manifest, input);
  const archives: ArchiveReport[] = [];
  for (const entry of manifest.entries) {
    const effective = effectiveEntry(entry, undefined);
    const local = await observeLocal(effective.local.path, input, now());
    archives.push(reportFor({
      archiveId: legacyArchiveId({ namespaceId: manifest.namespace.namespaceId, objectKey: entry.objectKey, versionId: effective.remoteReceipt.versionId }),
      entry: effective,
      localObserved: local.observation,
      discrepancies: discrepanciesOf(effective, local),
      status: 'ADOPTION_PENDING',
      completeness: deriveCompleteness(evidenceLevelsOf(local.observation)),
      deletionEligible: false,
    }));
  }
  return { dryRun: true, persisted: false, networkCalls: 0, archives };
};

/** What preparation hands persistence: the issued batch and the objects it
 * verified, still held (R4-4). */
interface PreparedRegistration {
  readonly batch: ArchiveBatch;
  readonly retained: LedgerHandles | null;
  /** The connection preparation read through (N10-2): the verified write
   * connection when a database existed, otherwise the read-only empty
   * ledger that initializes nothing (R3-3). */
  readonly ledger: SessionArchiveLedger;
  /** Whether `ledger` is that verified write connection persistence must
   * reuse, or persistence must open its creating write connection itself. */
  readonly writeConnection: boolean;
}

/**
 * Read the ledger and hash the retained files, without writing. Hashing is
 * slow enough for another registration to commit in between, so preparation
 * also records the archive ids it observed: the write transaction re-reads the
 * rows, re-runs the receipt checks and refuses a stale snapshot (N1).
 */
const prepareLegacyRegistration = async (input: SessionArchiveRegistrationInput & { readonly stateDir: string }): Promise<PreparedRegistration> => {
  const now = input.now ?? (() => new Date().toISOString());
  // The ledger objects are held before the first asynchronous step, and the
  // initial binding is derived from those descriptors: while they are held
  // the kernel cannot free their inodes, so no replacement can borrow the
  // recorded identity during preparation (R4-4). If acquisition observes
  // absence, keep that observation at the resolved location.
  const stateDir = canonicalLedgerLocation(input.stateDir);
  const retained = holdLedgerHandles(stateDir, false);
  const ledgerBinding = retained !== null ? bindingOf(retained) : Object.freeze({ stateDir, directoryId: null, ledgerId: null });
  const retainedRoot = input.retainedRoot === undefined ? undefined : resolve(input.retainedRoot);
  let manifest: ReturnType<typeof assertValidLegacyAdoptionManifest>;
  let authority: IssuedPreparation;
  let location: { manifest: ReturnType<typeof assertValidLegacyAdoptionManifest>; stateDir: string; retainedRoot: string | undefined };
  try {
    manifest = immutableArchiveData(assertValidLegacyAdoptionManifest(immutableArchiveData(input.manifest)));
    // The preparation identity, its confinement and the ledger location exist
    // before any hashing: only observations minted under them can be issued or
    // persisted (R3-2, N6), and only at the ledger held here (R4-4).
    authority = Object.freeze({
      preparation: Object.freeze({}),
      manifest,
      confinement: immutableArchiveData(await confinementContext(retainedRoot, [ledgerBinding.stateDir])),
      ledger: ledgerBinding,
    });
    location = { manifest, stateDir: ledgerBinding.stateDir, retainedRoot: retainedRoot === undefined ? undefined : authority.confinement.root };
    await assertLocalEvidence(manifest, location);
  } catch (error) {
    releaseLedgerHandles(retained);
    throw error;
  }
  const digest = manifestDigestOf(manifest);
  // Every ledger read that feeds a registration decision goes through the
  // one write connection opened here, whose identity the header write check
  // confirms at open — never through a separate read-only connection
  // (N10-2). The same connection is handed to persistence, which re-confirms
  // it inside the write transaction and re-reads every row there. The
  // objects verified stay held until persistence, so identity is never
  // re-derived from a pathname (R4-4).
  //
  // An absent database is the exception (R3-3): opening the creating write
  // connection here would leave a state directory, key and empty database
  // behind when preparation is abandoned before any commit. Preparation
  // then reads through the read-only empty ledger — its empty snapshot is
  // non-authoritative, and persistence re-reads and compares it inside the
  // write transaction on the creating connection it opens (ruling 11.4).
  let ledger: SessionArchiveLedger;
  let writeConnection = false;
  try {
    if (retained !== null && retained.database !== null) {
      ledger = openSessionArchiveLedger(ledgerBinding.stateDir, {
        expectedBinding: ledgerBinding,
        handles: retained,
        // The exclusive ledger lock is held from this open until persistence
        // closes the ledger, serializing the header confirmation (N10-1).
        lockOnOpen: true,
      });
      writeConnection = true;
    } else {
      ledger = retained !== null
        ? openSessionArchiveLedgerForRead(ledgerBinding.stateDir, ledgerBinding, retained)
        : openSessionArchiveLedgerForRead(ledgerBinding.stateDir, ledgerBinding);
    }
  } catch (error) {
    releaseLedgerHandles(retained);
    throw error;
  }
  try {
    const writes: ArchiveWrite[] = [];
    for (const entry of manifest.entries) {
      const current: ArchiveRow[] = ledger.findArchives(manifest.namespace.namespaceId, entry.objectKey);
      // Exactly one identity is active. A retired provisional row is never
      // merged into, so its successor's accumulated evidence survives, and an
      // ambiguous ledger is refused rather than resolved by sort order (R3-1).
      const active = current.filter((row) => row.status !== 'SUPERSEDED');
      if (active.length > 1) {
        throw new SessionArchiveConflictError(`${entry.objectKey} holds ${active.length} active identities; exactly one is allowed`);
      }
      for (const row of current) assertSameReceipt(entry, row.metadata.entry);
      const effective = effectiveEntry(entry, active[0]?.metadata.entry);
      assertMergedDigests(effective);
      const local = await observeLocal(effective.local.path, location, now(), authority.preparation);
      const archiveId = legacyArchiveId({ namespaceId: manifest.namespace.namespaceId, objectKey: entry.objectKey, versionId: effective.remoteReceipt.versionId });
      // A finalised object key never returns to its provisional identity: the
      // final identity is assigned once (design section 4.3).
      if (effective.remoteReceipt.versionId === null && current.some((row) => row.versionId !== null)) {
        throw new SessionArchiveConflictError(`${entry.objectKey} is already finalised; a registration without a version id cannot return to a provisional identity`);
      }
      // Only an *active* provisional identity is retired by a finalising
      // write; a retired one stays superseded, and repeating the transition is
      // an idempotent upsert of the final identity (MAJOR 7, R3-1).
      const provisional = active.find((row) => row.versionId === null && row.archiveId !== archiveId);
      writes.push({
        upsert: {
          archiveId,
          previousArchiveId: effective.remoteReceipt.versionId !== null ? provisional?.archiveId : undefined,
          namespaceId: manifest.namespace.namespaceId,
          bucket: manifest.namespace.bucket,
          prefix: manifest.namespace.prefix,
          objectKey: entry.objectKey,
          versionId: effective.remoteReceipt.versionId,
          status: 'ADOPTION_PENDING',
          completeness: deriveCompleteness(evidenceLevelsOf(local.observation)),
          kid: effective.crypto.kid,
          ciphertextSizeBytes: effective.remoteReceipt.ciphertextSizeBytes,
          metadata: {
            entry: effective, manifestDigest: digest, localObserved: local.observation,
            discrepancies: discrepanciesOf(effective, local),
            missingFields: missingFieldsOf(effective, local.observation),
            registeredAt: active[0]?.metadata.registeredAt ?? now(),
          },
        },
        // The whole observed snapshot, not just the archive ids: an enrichment
        // of the same identity also invalidates this preparation (N1).
        observed: archiveRowSnapshot(current),
        // Only a write carrying the provenance of this hashing may be
        // persisted: preparation is the sole issuer of that proof (R3-2, N6).
        observation: local.provenance,
      });
    }
    const preparedWrites = immutableArchiveData(writes);
    assertPreparedWrites(preparedWrites, authority);
    const batch = Object.freeze({ stateDir: ledgerBinding.stateDir, manifest, writes: preparedWrites });
    ISSUED_BATCHES.set(batch, authority);
    return { batch, retained, ledger, writeConnection };
  } catch (error) {
    // The preparation failure stays primary; a close failure is reported
    // with it instead of being discarded (N12-6).
    try { ledger.close(); } catch (closeError) {
      releaseLedgerHandles(retained);
      throw withCleanupFailure(error, closeError);
    }
    releaseLedgerHandles(retained);
    throw error;
  }
};

/**
 * Persist a prepared registration in one write transaction, through the
 * same verified write connection preparation read through (N10-2). When
 * preparation read an absent ledger through the empty read-only ledger
 * (R3-3), persistence opens the creating write connection here instead;
 * either way the transaction re-confirms the connection and re-reads
 * every row it writes from.
 */
const commitPreparedRegistration = (prepared: PreparedRegistration, now: string): RegisterReport => {
  const issued = assertArchivePreparation(prepared.batch);
  const ledger: SessionArchiveLedger = prepared.writeConnection
    ? prepared.ledger
    : openSessionArchiveLedger(prepared.batch.stateDir, {
      expectedBinding: issued.ledger,
      handles: prepared.retained ?? undefined,
    });
  let report: RegisterReport | undefined;
  let failure: unknown;
  try {
    ledger.applyArchives(prepared.batch, now);
    // Reports are read back from the ledger: status and deletion eligibility
    // are persisted state, never a constant (BLOCKER 2).
    const archives = prepared.batch.writes.map((write) => {
      const row = ledger.findArchives(write.upsert.namespaceId, write.upsert.objectKey)
        .find((item) => item.archiveId === write.upsert.archiveId);
      if (row === undefined) throw new SessionArchiveLedgerError(`registered archive ${write.upsert.archiveId} is missing from the ledger`);
      return archiveReportFromRow(row);
    });
    report = { dryRun: false, persisted: true, networkCalls: 0, archives };
  } catch (error) {
    failure = error;
  }
  // A close failure is reported on its own after a successful commit, and
  // together with the primary failure after a failed one: neither masks
  // the other (N12-6).
  try {
    ledger.close();
  } catch (closeError) {
    throw failure === undefined ? closeError : withCleanupFailure(failure, closeError);
  }
  if (failure !== undefined) throw failure;
  return report!;
};

/** Phase A registration. Nothing here can reach a remote client: the module
 * imports no network client and never calls the remote-client boundary. */
export const registerLegacyArchives = async (input: SessionArchiveRegistrationInput & { readonly stateDir: string }): Promise<RegisterReport> => {
  const now = input.now ?? (() => new Date().toISOString());
  const prepared = await prepareLegacyRegistration({ ...input, now });
  try {
    return commitPreparedRegistration(prepared, now());
  } finally {
    // One owner for the lifetime of the verified objects: preparation hands
    // them over, persistence uses them, this call releases them.
    releaseLedgerHandles(prepared.retained);
  }
};
