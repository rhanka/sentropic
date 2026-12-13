// Lot 1 RED 1.1, 1.2, 1.4 and the ledger half of 1.5 (DESIGN-r4-clean §13).
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, copyFileSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runSessionArchiveCli } from '../../src/session-archive/cli.js';
import { archiveRowSnapshot, assertPreparedWrites, immutableArchiveData, type ArchiveBatch, type ArchiveWrite, type IssuedPreparation } from '../../src/session-archive/archive-writes.js';
import { decryptBlob, encryptBlob, loadOrCreateKey } from '../../src/session-archive/ledger-crypto.js';
import * as ledgerCrypto from '../../src/session-archive/ledger-crypto.js';
import { legacyArchiveId, listExistingArchives, openSessionArchiveLedger, openSessionArchiveLedgerForRead, SESSION_ARCHIVE_LEDGER_FILE } from '../../src/session-archive/ledger.js';
import * as ledgerModule from '../../src/session-archive/ledger.js';
import { anchoredName, captureLedgerBinding, holdLedgerHandles, releaseLedgerHandles, type LedgerHandles } from '../../src/session-archive/ledger-files.js';
import * as ledgerFiles from '../../src/session-archive/ledger-files.js';
import type { ArchiveUpsert, StoredDiscrepancy, StoredLocalObservation } from '../../src/session-archive/ledger.js';
import { absentLocalEvidence, assertConfinedLocalPath, confinementContext, OBSERVATION_PROVENANCE, observeLocalFile, type ObservationProvenance } from '../../src/session-archive/local-hash.js';
import * as localHash from '../../src/session-archive/local-hash.js';
import { assertValidLegacyAdoptionManifest, parseLegacyAdoptionManifest, type LegacyAdoptionEntry, type LegacyAdoptionManifest } from '../../src/session-archive/manifest.js';
import { discrepanciesOf, missingFieldsOf } from '../../src/session-archive/register-report.js';
import { installSessionArchiveRemoteClientFactory } from '../../src/session-archive/remote-boundary.js';
import { assertArchivePreparation, planLegacyRegistration, registerLegacyArchives, type SessionArchiveRegistrationInput } from '../../src/session-archive/register.js';
import * as registrationModule from '../../src/session-archive/register.js';
import { installNetworkDeny, networkSpecifiersIn, sessionArchiveGraph, sessionArchiveSources } from './offline-guard.js';
import { RUNBOOK_PREFIX, RUNBOOK_UPLOADS, runbookManifest, runbookManifestText } from './runbook-fixture.js';

let beforeSqliteWriteOpen: ((path: string) => () => void) | undefined;
let sqliteOpens: boolean[] | undefined;
// Fault seams for the ledger lock (item 3): a lock whose initialization or
// release fails must not leave an entry that blocks every later registration.
const fileFaults = vi.hoisted(() => ({ lockFsyncFailure: false, lockInitReplaceEntry: false, lockUnlinkFailure: false, trackCloses: false, closed: [] as string[] }));
vi.mock('node:fs', async (load) => {
  const fs = await load<typeof import('node:fs')>();
  return {
    ...fs,
    unlinkSync: (path: Parameters<typeof fs.unlinkSync>[0]) => {
      if (fileFaults.lockUnlinkFailure && String(path).endsWith('ledger.sqlite3.lock')) {
        throw Object.assign(new Error('EIO: simulated unlink failure'), { code: 'EIO' });
      }
      return fs.unlinkSync(path);
    },
    closeSync: (fd: Parameters<typeof fs.closeSync>[0]) => {
      // Name the descriptor's target before closing it, so a test can prove a
      // cleanup closed what a failing step could not remove (N12-6).
      if (fileFaults.trackCloses) {
        try { fileFaults.closed.push(fs.readlinkSync(`/proc/self/fd/${fd}`)); } catch { /* the descriptor is already gone */ }
      }
      return fs.closeSync(fd);
    },
    fsyncSync: (fd: number) => {
      if (fileFaults.lockFsyncFailure) {
        let target = '';
        try { target = fs.readlinkSync(`/proc/self/fd/${fd}`); } catch { target = ''; }
        if (target.endsWith('ledger.sqlite3.lock')) {
          if (fileFaults.lockInitReplaceEntry) {
            try {
              fs.unlinkSync(target);
              fs.writeFileSync(target, '9998\n2026-01-03T00:00:00.000Z\nfedcba9876543210\n', { mode: 0o600 });
            } catch { /* the entry the test replaces is created best-effort */ }
          }
          throw Object.assign(new Error('EIO: simulated lock fsync failure'), { code: 'EIO' });
        }
      }
      return fs.fsyncSync(fd);
    },
  };
});
const nonceFaults = vi.hoisted(() => ({ queue: [] as number[] }));
vi.mock('node:crypto', async (load) => {
  const crypto = await load<typeof import('node:crypto')>();
  return {
    ...crypto,
    randomBytes: (size: number) => {
      if (size === 4 && nonceFaults.queue.length > 0) {
        const value = nonceFaults.queue.shift()!;
        const bytes = Buffer.alloc(4);
        bytes.writeInt32BE(value);
        return bytes;
      }
      return crypto.randomBytes(size);
    },
  };
});
vi.mock('node:sqlite', async (load) => {
  const sqlite = await load<typeof import('node:sqlite')>();
  return {
    ...sqlite,
    DatabaseSync: class extends sqlite.DatabaseSync {
      constructor(path: ConstructorParameters<typeof DatabaseSync>[0], options: ConstructorParameters<typeof DatabaseSync>[1] = {}) {
        sqliteOpens?.push(options.readOnly === true);
        if (beforeSqliteWriteOpen === undefined || options.readOnly) {
          super(path, options);
        } else {
          // Separate SQLite's pathname resolution from its subsequent file open.
          const resolved = realpathSync(path);
          const restore = beforeSqliteWriteOpen(resolved);
          try { super(resolved, options); } finally { restore(); }
        }
      }
    },
  };
});

const PREFIX = RUNBOOK_PREFIX;
const KEYS = RUNBOOK_UPLOADS.map((upload) => upload.key);
const shaOf = async (path: string) => createHash('sha256').update(await readFile(path)).digest('hex');
const entry = (suffix: string, extra: Record<string, unknown> = {}) => ({
  objectKey: PREFIX + suffix, tool: suffix.split('/')[0],
  crypto: { format: 'SAE1', kid: 'k1-2026-12-10' },
  remoteReceipt: { versionId: null, etag: null, ciphertextSizeBytes: 100, ciphertextSha256: null, ciphertextSha256Excerpt: '8e07733f…aa35f', retentionMode: 'GOVERNANCE', retentionUntil: '2027-12-10' },
  plaintext: { compressedSizeBytes: null, compressedSha256: null, compressedSha256Excerpt: null },
  local: { path: null }, placement: { sourceRoot: null, sessionIds: [] },
  completeness: 'UNKNOWN', provenance: { receiptRefs: ['runbook'], evidenceLevels: ['OPERATOR_REPORTED'] },
  ...extra,
});
/** The same upload with a version id, as a later verification reports it.
 * The full digest agrees with the excerpt the fixture already carries. */
const RECEIPT_V2 = {
  versionId: 'v-2', etag: null, ciphertextSizeBytes: 100,
  ciphertextSha256: `8e07733f${'c'.repeat(51)}aa35f`, ciphertextSha256Excerpt: null,
  retentionMode: 'GOVERNANCE', retentionUntil: '2027-12-10',
} as const;
const manifestOf = (entries: unknown[], namespace: Record<string, unknown> = {}) => parseLegacyAdoptionManifest(JSON.stringify({
  schema: 'legacy-adoption-v1',
  namespace: { namespaceId: 'ns-real-1', bucket: 'sentropic-session-archive', prefix: PREFIX, ...namespace },
  entries,
}));

// Test state lives on tmpfs when available: measured container overlay
// fsync latency is 2.4-11.4s per sync (BLOCKER 3 probe), which is host
// infrastructure cost, not code cost. Production ledgers keep
// synchronous=FULL on the operator's disk; only the test medium changes.
const tempBase = existsSync('/dev/shm') ? '/dev/shm' : tmpdir();
const tempDirs: string[] = [];
const makeTemp = async (prefix: string): Promise<string> => {
  const dir = await mkdtemp(join(tempBase, prefix));
  tempDirs.push(dir);
  return dir;
};
const stateDirIn = async (root: string): Promise<string> => {
  const dir = join(root, 'state');
  await mkdir(dir, { recursive: false });
  return dir;
};
const freshStateDir = async (): Promise<string> => stateDirIn(await makeTemp('sa-l1-state-'));
/** A ledger database carrying this module's format magic and no schema: an
 * eligible format whose schema state is still uninitialized, so either N12-2
 * dimension can be changed on its own. */
const seedFormatWithoutSchema = async (stateDir: string): Promise<void> => {
  const db = new DatabaseSync(join(stateDir, SESSION_ARCHIVE_LEDGER_FILE));
  try { db.exec(`PRAGMA main.application_id = ${ledgerModule.SESSION_ARCHIVE_LEDGER_APPLICATION_ID}`); } finally { db.close(); }
};
/** The tables a ledger database holds, read through a read-only connection. */
const ledgerTables = (stateDir: string): string[] => {
  const db = new DatabaseSync(join(stateDir, SESSION_ARCHIVE_LEDGER_FILE), { readOnly: true });
  try {
    return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>).map((row) => row.name);
  } finally { db.close(); }
};

interface LedgerProbeRow {
  readonly object_key: string;
  readonly status: string;
  readonly completeness: string;
  readonly ciphertext_size_bytes: number | null;
  readonly kind: string | null;
  readonly deletion_eligible: number | null;
}
const ledgerProbe = (stateDir: string): LedgerProbeRow[] => {
  const db = new DatabaseSync(join(stateDir, SESSION_ARCHIVE_LEDGER_FILE), { readOnly: true });
  try {
    return db.prepare(`SELECT a.object_key, a.status, a.completeness, a.ciphertext_size_bytes, h.kind, h.deletion_eligible
      FROM archives a LEFT JOIN holds h ON h.archive_id = a.archive_id ORDER BY a.object_key, a.status`).all() as unknown as LedgerProbeRow[];
  } finally { db.close(); }
};
/** One page-1 header field, read through a read-only connection. */
const headerField = (stateDir: string, field: 'application_id' | 'user_version'): () => number => () => {
  const db = new DatabaseSync(join(stateDir, SESSION_ARCHIVE_LEDGER_FILE), { readOnly: true });
  try { return Number((db.prepare(`PRAGMA ${field}`).get() as Record<string, number>)[field]); } finally { db.close(); }
};
const ledgerExec = (stateDir: string, sql: string, ...params: Array<string | number | null>): void => {
  const db = new DatabaseSync(join(stateDir, SESSION_ARCHIVE_LEDGER_FILE));
  try { db.prepare(sql).run(...params); } finally { db.close(); }
};
/** The ledger key as it sits beside the database, read through its directory. */
const storedKey = (stateDir: string): Buffer => {
  const handles = holdLedgerHandles(stateDir, false);
  if (handles === null) throw new Error(`no ledger directory at ${stateDir}`);
  try { return loadOrCreateKey(handles.directory, false).material; } finally { releaseLedgerHandles(handles); }
};
/** The stored metadata entry, decrypted, as the ledger holds it. A retired
 * provisional row is never what "the stored entry" means (R3-1). */
const storedEntry = (stateDir: string, objectKey: string): LegacyAdoptionEntry | undefined => {
  const key = storedKey(stateDir);
  const db = new DatabaseSync(join(stateDir, SESSION_ARCHIVE_LEDGER_FILE), { readOnly: true });
  try {
    const row = db.prepare(`SELECT archive_id, namespace_id, object_key, metadata_blob FROM archives
      WHERE object_key = ? AND status != 'SUPERSEDED'`)
      .get(objectKey) as unknown as { archive_id: string; namespace_id: string; object_key: string; metadata_blob: string } | undefined;
    if (row === undefined) return undefined;
    return decryptBlob(key, { archiveId: row.archive_id, namespaceId: row.namespace_id, objectKey: row.object_key }, row.metadata_blob).entry;
  } finally { db.close(); }
};
/** An upsert for the ledger API, as a second writer would build it. */
const upsertOf = (manifest: LegacyAdoptionManifest, entryOverride: LegacyAdoptionEntry, status = 'ADOPTION_PENDING'): ArchiveUpsert => {
  // The ledger re-derives these from the recorded observation, so a concurrent
  // writer has to build them the same way preparation does (R3-2).
  const localObserved = null;
  const missing = entryOverride.local.path !== null;
  return {
    archiveId: legacyArchiveId({
      namespaceId: manifest.namespace.namespaceId,
      objectKey: entryOverride.objectKey,
      versionId: entryOverride.remoteReceipt.versionId,
    }),
    namespaceId: manifest.namespace.namespaceId, bucket: manifest.namespace.bucket, prefix: manifest.namespace.prefix,
    objectKey: entryOverride.objectKey, versionId: entryOverride.remoteReceipt.versionId, status,
    completeness: 'UNKNOWN', kid: entryOverride.crypto.kid, ciphertextSizeBytes: entryOverride.remoteReceipt.ciphertextSizeBytes,
    metadata: {
      entry: entryOverride, manifestDigest: 'concurrent-writer', localObserved,
      discrepancies: discrepanciesOf(entryOverride, { observation: localObserved, missing }),
      missingFields: missingFieldsOf(entryOverride, localObserved),
      registeredAt: new Date().toISOString(),
    },
  };
};
const fixtureAuthority = (context: Pick<IssuedPreparation, 'confinement' | 'ledger'>) => context;
type FixtureAuthority = ReturnType<typeof fixtureAuthority>;
const realAuthority = assertArchivePreparation;
const fixtureBatches = new WeakMap<ArchiveBatch, IssuedPreparation>();

/** Supply an intentionally invalid batch beyond the authority gate to test transaction guards independently. */
const fixtureBatch = ({ manifest, writes, preparation }: {
  manifest: LegacyAdoptionManifest; writes: readonly ArchiveWrite[]; preparation: FixtureAuthority;
}): ArchiveBatch => {
  const authority = { ...preparation, manifest: assertValidLegacyAdoptionManifest(manifest), preparation };
  const batch = immutableArchiveData({ stateDir: authority.ledger.stateDir, manifest: authority.manifest, writes });
  assertPreparedWrites(batch.writes, authority);
  fixtureBatches.set(batch, authority);
  vi.spyOn(registrationModule, 'assertArchivePreparation').mockImplementation((candidate) => fixtureBatches.get(candidate) ?? realAuthority(candidate));
  return batch;
};

const issue = (
  manifest: LegacyAdoptionManifest,
  stateDir: string,
  writes: readonly ArchiveWrite[],
  preparation: FixtureAuthority = fixtureAuthority({
    confinement: { root: '', forbid: [] }, ledger: captureLedgerBinding(stateDir),
  }),
): ArchiveBatch => fixtureBatch({ manifest, writes, preparation });

/** Observe the genuine batch at the ledger boundary while leaving the filesystem read-only. */
const captureRegistration = async (input: SessionArchiveRegistrationInput & { stateDir: string }): Promise<{ batch: ArchiveBatch }> => {
  let captured: ArchiveBatch | undefined;
  const stopped = new Error('captured registration before persistence');
  // Preparation reads through the connection this mock supplies, so the
  // fake delegates reads to the real (absent-safe) read ledger: captures
  // observe the same snapshots a real preparation would (N10-2).
  const opener = vi.spyOn(ledgerModule, 'openSessionArchiveLedger').mockImplementation((stateDir) => {
    const readThrough = <T>(read: (ledger: ReturnType<typeof openSessionArchiveLedgerForRead>) => T): T => {
      const ledger = openSessionArchiveLedgerForRead(stateDir);
      try { return read(ledger); } finally { ledger.close(); }
    };
    return {
      stateDir,
      findArchives: (namespaceId: string, objectKey: string) => readThrough((ledger) => ledger.findArchives(namespaceId, objectKey)),
      listArchives: () => readThrough((ledger) => ledger.listArchives()),
      close: () => undefined,
      applyArchives: (batch: ArchiveBatch) => { captured = batch; throw stopped; },
    };
  });
  try {
    await expect(registerLegacyArchives(input)).rejects.toBe(stopped);
    if (captured === undefined) throw new Error('registration did not supply a batch');
    return { batch: captured };
  } finally { opener.mockRestore(); }
};

const applyCapturedRegistration = ({ stateDir, prepared }: { stateDir: string; prepared: { batch: ArchiveBatch } }): void => {
  const { ledger: expectedBinding } = assertArchivePreparation(prepared.batch);
  const ledger = openSessionArchiveLedger(stateDir, { expectedBinding });
  try { ledger.applyArchives(prepared.batch, new Date().toISOString()); } finally { ledger.close(); }
};
/** Write through the ledger as a concurrent process already did, then close. */
const concurrentWrite = (stateDir: string, manifest: LegacyAdoptionManifest, upsert: ArchiveUpsert): void => {
  const ledger = openSessionArchiveLedger(stateDir);
  try {
    const observed = archiveRowSnapshot(ledger.findArchives(upsert.namespaceId, upsert.objectKey));
    ledger.applyArchives(issue(manifest, stateDir, [{ upsert, observed, observation: absentLocalEvidence() }]), new Date().toISOString());
  } finally { ledger.close(); }
};
const cliJson = async (argv: readonly string[]): Promise<{ code: number; body: Record<string, unknown>; stderr: string }> => {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runSessionArchiveCli(argv, { stdout: (text) => out.push(text), stderr: (text) => err.push(text) });
  return { code, body: out.join('') === '' ? {} : JSON.parse(out.join('')) as Record<string, unknown>, stderr: err.join('') };
};

beforeEach(() => {
  // Absent credentials, established before any test runs (MAJOR 5): Lot 1
  // must neither require nor read them.
  for (const key of Object.keys(process.env)) if (key.startsWith('SESSION_ARCHIVE_S3_')) delete process.env[key];
});
afterEach(async () => {
  vi.restoreAllMocks();
  fileFaults.lockFsyncFailure = false;
  fileFaults.lockInitReplaceEntry = false;
  fileFaults.lockUnlinkFailure = false;
  fileFaults.trackCloses = false;
  fileFaults.closed.length = 0;
  nonceFaults.queue.length = 0;
  for (const key of Object.keys(process.env)) if (key.startsWith('SESSION_ARCHIVE_S3_')) delete process.env[key];
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe('registration (RED 1.1)', () => {
  it('uses only the verified write connection to register against an existing ledger', async () => {
    const stateDir = await freshStateDir();
    const input = { manifest: manifestOf([entry(KEYS[0]!)]), stateDir };
    await registerLegacyArchives(input);
    const opens: boolean[] = [];
    sqliteOpens = opens;
    try {
      await expect(registerLegacyArchives(input)).resolves.toMatchObject({ persisted: true });
      expect(opens).toEqual([false]);
    } finally { sqliteOpens = undefined; }
  });

  it('registers the four runbook uploads with zero network construction', async () => {
    const deny = installNetworkDeny();
    const constructed: string[] = [];
    installSessionArchiveRemoteClientFactory(() => {
      constructed.push('remote client');
      throw new Error('Lot 1 must not construct a remote client');
    });
    try {
      expect(process.env.SESSION_ARCHIVE_S3_SECRET_ACCESS_KEY).toBeUndefined();
      const stateDir = await freshStateDir();
      const report = await registerLegacyArchives({ manifest: runbookManifest(), stateDir });
      expect(report.dryRun).toBe(false);
      expect(report.persisted).toBe(true);
      expect(report.networkCalls).toBe(0);
      // The boundary factory exists and is the only construction point; it was
      // never called, and no egress primitive was touched (MAJOR 4).
      expect(constructed).toEqual([]);
      expect(deny.attempts).toEqual([]);
      expect(report.archives.map((archive) => archive.objectKey)).toEqual(RUNBOOK_UPLOADS.map((upload) => PREFIX + upload.key));
      const rows = ledgerProbe(stateDir);
      expect(rows).toHaveLength(4);
      for (const [index, archive] of report.archives.entries()) {
        const upload = RUNBOOK_UPLOADS[index]!;
        expect(archive.status).toBe('ADOPTION_PENDING');
        expect(archive.completeness).toBe('UNKNOWN');
        expect(archive.deletionEligible).toBe(false);
        expect(archive.missingFields).toEqual(expect.arrayContaining([
          'remoteReceipt.versionId', 'remoteReceipt.etag',
          'remoteReceipt.ciphertextSha256', 'plaintext.compressedSha256', 'local.path',
        ]));
        expect(archive.missingFields).not.toContain('remoteReceipt.ciphertextSizeBytes');
        const row = rows.find((item) => item.object_key === PREFIX + upload.key)!;
        // The ledger carries the operator-reported size, never a placeholder.
        expect(row.ciphertext_size_bytes).toBe(upload.size);
        expect(row.kind).toBe('ADOPTION_HOLD');
        expect(row.deletion_eligible).toBe(0);
      }
      expect(new Set(report.archives.map((archive) => archive.archiveId)).size).toBe(4);
      // Static guards: nothing reachable from the module imports or reads a
      // network client, and no credential variable is even referenced.
      expect(networkSpecifiersIn(sessionArchiveGraph().bare)).toEqual([]);
      expect(sessionArchiveSources()).not.toMatch(/SESSION_ARCHIVE_S3_/u);
      expect(sessionArchiveSources()).not.toMatch(/@aws-sdk|\bfetch\s*\(/u);
    } finally {
      installSessionArchiveRemoteClientFactory(null);
      deny.restore();
    }
  });

  it('plans without writing a ledger and never touches a remote client', async () => {
    const stateDir = await freshStateDir();
    const report = await planLegacyRegistration({ manifest: parseLegacyAdoptionManifest(runbookManifestText()) });
    expect(report.dryRun).toBe(true);
    expect(report.persisted).toBe(false);
    expect(report.archives).toHaveLength(4);
    expect(existsSync(join(stateDir, SESSION_ARCHIVE_LEDGER_FILE))).toBe(false);
  });
});

describe('registration (RED 1.2)', () => {
  it('detects mismatching operator receipts against independently computed local hashes', async () => {
    const root = await makeTemp('sa-l1-local-');
    const mismatchedPath = join(root, 'archive-a.tar.zst');
    const matchingPath = join(root, 'archive-b.tar.zst');
    await writeFile(mismatchedPath, 'synthetic-zstd-bytes-for-lot-1');
    await writeFile(matchingPath, 'another-synthetic-zstd-payload');
    await utimes(mismatchedPath, new Date(), new Date());
    const realSha = await shaOf(mismatchedPath);
    const realSize = statSync(mismatchedPath).size;
    const matchingSha = await shaOf(matchingPath);
    const report = await registerLegacyArchives({
      retainedRoot: root,
      stateDir: await freshStateDir(),
      manifest: manifestOf([
        entry(KEYS[0]!, {
          local: { path: mismatchedPath },
          plaintext: { compressedSizeBytes: realSize + 7, compressedSha256: 'b'.repeat(64), compressedSha256Excerpt: null },
        }),
        entry(KEYS[1]!, {
          local: { path: matchingPath },
          plaintext: { compressedSizeBytes: statSync(matchingPath).size, compressedSha256: matchingSha, compressedSha256Excerpt: null },
        }),
      ]),
    });
    const [bad, good] = report.archives;
    expect(bad?.localObserved?.sha256).toBe(realSha);
    expect(bad?.localObserved?.sizeBytes).toBe(realSize);
    expect(bad?.discrepancies.map((item) => item.field)).toEqual(expect.arrayContaining(['compressedSha256', 'compressedSizeBytes']));
    expect(good?.discrepancies).toEqual([]);
    expect(bad?.status).toBe('ADOPTION_PENDING');
    expect(bad?.status).not.toMatch(/VERIFIED/u);
  });
});

describe('registration (RED 1.4 + 1.5)', () => {
  it('preserves identity, evidence and holds across repeats and restart', async () => {
    const stateDir = await freshStateDir();
    const manifest = manifestOf([entry(KEYS[2]!)]);
    const first = await registerLegacyArchives({ manifest, stateDir });
    const second = await registerLegacyArchives({ manifest, stateDir });
    expect(second.archives[0]?.archiveId).toBe(first.archives[0]?.archiveId);
    expect(second.archives).toHaveLength(1);
    const status = await cliJson(['session-archive', 'status', '--state-dir', stateDir, '--json']);
    expect(status.code).toBe(0);
    const archives = status.body.archives as Array<{ archiveId: string; status: string; deletionEligible: boolean }>;
    expect(archives).toHaveLength(1);
    expect(archives[0]?.archiveId).toBe(first.archives[0]?.archiveId);
    expect(archives[0]?.status).toBe('ADOPTION_PENDING');
    expect(archives[0]?.deletionEligible).toBe(false);
    expect(ledgerProbe(stateDir).map((row) => [row.kind, row.deletion_eligible])).toEqual([['ADOPTION_HOLD', 0]]);
  });

  it('reports the status and deletion eligibility the ledger holds', async () => {
    const stateDir = await freshStateDir();
    await registerLegacyArchives({ manifest: manifestOf([entry(KEYS[2]!)]), stateDir });
    // A hold released elsewhere must be visible; so must a changed status.
    ledgerExec(stateDir, "UPDATE archives SET status = 'RETENTION_EXPIRED'");
    ledgerExec(stateDir, 'UPDATE holds SET deletion_eligible = 1');
    const released = await cliJson(['session-archive', 'status', '--state-dir', stateDir, '--json']);
    const releasedArchives = released.body.archives as Array<{ status: string; deletionEligible: boolean }>;
    expect(releasedArchives[0]?.status).toBe('RETENTION_EXPIRED');
    expect(releasedArchives[0]?.deletionEligible).toBe(true);
    // Fail closed: no hold row means no deletion eligibility.
    ledgerExec(stateDir, 'DELETE FROM holds');
    const orphan = await cliJson(['session-archive', 'status', '--state-dir', stateDir, '--json']);
    const orphanArchives = orphan.body.archives as Array<{ deletionEligible: boolean }>;
    expect(orphanArchives[0]?.deletionEligible).toBe(false);
  });

  it('refuses to finalise an archive whose hold is deletion-eligible', async () => {
    const stateDir = await freshStateDir();
    await registerLegacyArchives({ manifest: manifestOf([entry(KEYS[2]!)]), stateDir });
    ledgerExec(stateDir, 'UPDATE holds SET deletion_eligible = 1');
    await expect(registerLegacyArchives({
      stateDir,
      manifest: manifestOf([entry(KEYS[2]!, { remoteReceipt: { ...RECEIPT_V2 } })]),
    })).rejects.toThrow(/deletion-eligible/iu);
    // Nothing was written: the corrupted hold is left exactly as it is and no
    // adoption-pending row is created or overwritten over it (N2).
    const rows = ledgerProbe(stateDir);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe('ADOPTION_PENDING');
    expect(rows[0]?.kind).toBe('ADOPTION_HOLD');
    expect(rows[0]?.deletion_eligible).toBe(1);
  });

  it('retires a finalised provisional identity without deleting its row', async () => {
    const stateDir = await freshStateDir();
    const provisional = await registerLegacyArchives({ manifest: manifestOf([entry(KEYS[2]!)]), stateDir });
    // A legitimate hold that is not the adoption hold: it must survive the
    // identity transition, and it must never become deletion-eligible.
    ledgerExec(stateDir, "UPDATE holds SET kind = 'RESTORE_HOLD'");
    const finalized = await registerLegacyArchives({
      stateDir,
      manifest: manifestOf([entry(KEYS[2]!, { remoteReceipt: { ...RECEIPT_V2 } })]),
    });
    expect(finalized.archives[0]?.archiveId).not.toBe(provisional.archives[0]?.archiveId);
    // Both identities stay readable: the earlier one is retired, never
    // cascade-deleted with its hold and receipt (MAJOR 7).
    expect(ledgerProbe(stateDir).map((row) => [row.status, row.kind, row.deletion_eligible])).toEqual([
      ['ADOPTION_PENDING', 'ADOPTION_HOLD', 0],
      ['SUPERSEDED', 'RESTORE_HOLD', 0],
    ]);
  });

  it('refuses conflicting receipts without partial writes and never modifies originals', async () => {
    const stateDir = await freshStateDir();
    const root = await makeTemp('sa-l1-orig-');
    const localPath = join(root, 'keep.tar.zst');
    await writeFile(localPath, 'original-bytes-must-survive');
    const before = statSync(localPath);
    const receipt = (overrides: Record<string, unknown>) => entry(KEYS[3]!, {
      local: { path: localPath },
      remoteReceipt: {
        versionId: 'v-1', etag: '"abc"', ciphertextSizeBytes: 5,
        ciphertextSha256: 'a'.repeat(64), ciphertextSha256Excerpt: null,
        retentionMode: 'COMPLIANCE', retentionUntil: '2030-01-01', ...overrides,
      },
    });
    await registerLegacyArchives({ manifest: manifestOf([receipt({})]), stateDir, retainedRoot: root });
    const conflicts: Array<[string, Record<string, unknown>]> = [
      ['ciphertext digest', { ciphertextSha256: 'b'.repeat(64) }],
      ['etag', { etag: '"def"' }],
      ['retention downgrade', { retentionMode: 'GOVERNANCE' }],
      ['retention date', { retentionUntil: '2029-01-01' }],
    ];
    for (const [name, overrides] of conflicts) {
      const conflicting = manifestOf([receipt(overrides), entry(KEYS[0]!)]);
      await expect(registerLegacyArchives({ manifest: conflicting, stateDir, retainedRoot: root }), name).rejects.toThrow(/conflict/iu);
    }
    expect(ledgerProbe(stateDir)).toHaveLength(1);
    expect(await readFile(localPath, 'utf8')).toBe('original-bytes-must-survive');
    expect(statSync(localPath).mtimeMs).toBe(before.mtimeMs);
  });

  it('refuses a namespace re-registered at another bucket location', async () => {
    const stateDir = await freshStateDir();
    await registerLegacyArchives({ manifest: manifestOf([entry(KEYS[0]!)]), stateDir });
    const moved = manifestOf([entry('vibe/2026-12/other.tar.zst.enc', { objectKey: 'sessions/other/vibe/2026-12/other.tar.zst.enc' })], { prefix: 'sessions/other/' });
    await expect(registerLegacyArchives({ manifest: moved, stateDir })).rejects.toThrow(/namespace/iu);
  });
});

describe('ledger privacy and schema (MAJOR 9)', () => {
  it('keeps the database and its WAL private while the ledger is open', async () => {
    const stateDir = await freshStateDir();
    const manifest = manifestOf([entry(KEYS[0]!)]);
    await registerLegacyArchives({ manifest, stateDir });
    const ledger = openSessionArchiveLedger(stateDir);
    try {
      concurrentWrite(stateDir, manifest, upsertOf(manifest, manifest.entries[0]!));
      const dbPath = join(stateDir, SESSION_ARCHIVE_LEDGER_FILE);
      expect(statSync(dbPath).mode & 0o777).toBe(0o600);
      for (const suffix of ['-wal', '-shm']) {
        const path = `${dbPath}${suffix}`;
        if (existsSync(path)) expect(statSync(path).mode & 0o777, suffix).toBe(0o600);
      }
      expect(statSync(stateDir).mode & 0o777).toBe(0o700);
    } finally {
      ledger.close();
    }
  });

  it('keeps the ledger key file private', async () => {
    const stateDir = await freshStateDir();
    await registerLegacyArchives({ manifest: manifestOf([entry(KEYS[0]!)]), stateDir });
    expect(statSync(join(stateDir, 'ledger.key')).mode & 0o777).toBe(0o600);
  });

  it('writes the ledger format magic at creation and keeps it on every open (item 1)', async () => {
    const stateDir = await freshStateDir();
    await registerLegacyArchives({ manifest: manifestOf([entry(KEYS[0]!)]), stateDir });
    const applicationId = headerField(stateDir, 'application_id');
    // The module owns page 1: the magic is the ledger format, written once at
    // creation and confirmed on every open, never a per-writer marker.
    expect(applicationId()).toBe(ledgerModule.SESSION_ARCHIVE_LEDGER_APPLICATION_ID);
    await registerLegacyArchives({ manifest: manifestOf([entry(KEYS[1]!)]), stateDir });
    expect(applicationId()).toBe(ledgerModule.SESSION_ARCHIVE_LEDGER_APPLICATION_ID);
  });

  it('refuses a foreign application id and never rewrites it (item 1)', async () => {
    const stateDir = await freshStateDir();
    await registerLegacyArchives({ manifest: manifestOf([entry(KEYS[0]!)]), stateDir });
    const rows = ledgerProbe(stateDir);
    ledgerExec(stateDir, 'PRAGMA user_version = 424242');
    ledgerExec(stateDir, 'PRAGMA application_id = 9001');
    await expect(registerLegacyArchives({ manifest: manifestOf([entry(KEYS[1]!)]), stateDir }))
      .rejects.toThrow(/not a session archive ledger|format/iu);
    // A ledger this module did not format is refused, never adopted or repaired:
    // neither header field the confirmation writes may have moved (N12-1).
    expect(headerField(stateDir, 'application_id')()).toBe(9001);
    expect(headerField(stateDir, 'user_version')()).toBe(424242);
    expect(ledgerProbe(stateDir)).toEqual(rows);
  });

  it('refuses a database that carries tables but no ledger format magic (item 1)', async () => {
    const stateDir = await freshStateDir();
    const db = new DatabaseSync(join(stateDir, SESSION_ARCHIVE_LEDGER_FILE));
    try {
      db.exec('CREATE TABLE legacy_marker (id TEXT PRIMARY KEY)');
      db.exec('PRAGMA main.user_version = 424242');
    } finally { db.close(); }
    expect(() => openSessionArchiveLedger(stateDir)).toThrow(/format magic/iu);
    // The refusal happens before the confirmation write: a database carrying
    // tables but no magic keeps the zero application id and its user_version
    // exactly as they were (N12-1).
    expect(headerField(stateDir, 'application_id')()).toBe(0);
    expect(headerField(stateDir, 'user_version')()).toBe(424242);
  });

  it('counts a user table whose name only looks like an internal one (N13-1)', async () => {
    const stateDir = await freshStateDir();
    const db = new DatabaseSync(join(stateDir, SESSION_ARCHIVE_LEDGER_FILE));
    try {
      // Only the literal prefix `sqlite_` marks a table as internal. A LIKE
      // pattern reads the underscore as a wildcard, so this user table would be
      // hidden from the count and its database adopted as unformatted.
      db.exec('CREATE TABLE sqliteData (id TEXT PRIMARY KEY)');
      db.exec('PRAGMA main.user_version = 424242');
    } finally { db.close(); }
    expect(() => openSessionArchiveLedger(stateDir)).toThrow(/format magic/iu);
    // The refusal precedes every write: both header fields stay the database's
    // own and the table that made it ineligible is intact (N13-1).
    expect(headerField(stateDir, 'application_id')()).toBe(0);
    expect(headerField(stateDir, 'user_version')()).toBe(424242);
    const probe = new DatabaseSync(join(stateDir, SESSION_ARCHIVE_LEDGER_FILE), { readOnly: true });
    try {
      const names = (probe.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name);
      expect(names).toEqual(['sqliteData']);
    } finally { probe.close(); }
  });

  it('refuses a foreign format still pending in the WAL without writing either header field (N12-1)', async () => {
    const stateDir = await freshStateDir();
    await registerLegacyArchives({ manifest: manifestOf([entry(KEYS[0]!)]), stateDir });
    const dbPath = join(stateDir, SESSION_ARCHIVE_LEDGER_FILE);
    const raw = new DatabaseSync(dbPath);
    try {
      raw.exec('PRAGMA main.user_version = 424242');
      raw.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
      // Committed to the WAL only: the main file on its own still shows this
      // module's magic, so a held-descriptor read cannot see the refusal.
      raw.exec('PRAGMA main.application_id = 9001');
      const effective = Number((raw.prepare('PRAGMA application_id').get() as { application_id: number }).application_id);
      expect(effective).toBe(9001);
      expect(readFileSync(dbPath).subarray(68, 72).readInt32BE()).toBe(ledgerModule.SESSION_ARCHIVE_LEDGER_APPLICATION_ID);
      await expect(registerLegacyArchives({ manifest: manifestOf([entry(KEYS[1]!)]), stateDir }))
        .rejects.toThrow(/not a session archive ledger|format/iu);
    } finally { raw.close(); }
    // Effective header fields are exactly the refused database's own: the
    // foreign id stayed and the confirmation nonce was never committed.
    expect(headerField(stateDir, 'application_id')()).toBe(9001);
    expect(headerField(stateDir, 'user_version')()).toBe(424242);
  });
});

describe('retained archive confinement (MAJOR 12)', () => {
  it('refuses a path outside the retained root, a dotfile and a symlink', async () => {
    const root = await makeTemp('sa-l1-confine-');
    const outside = await makeTemp('sa-l1-outside-');
    const outsideFile = join(outside, 'secret.txt');
    await writeFile(outsideFile, 'not evidence');
    await writeFile(join(root, '.dotfile'), 'not evidence');
    await symlink(outsideFile, join(root, 'link.tar.zst'));
    const withLocal = (path: string) => manifestOf([entry(KEYS[0]!, { local: { path } })]);
    const stateDir = await freshStateDir();
    await expect(registerLegacyArchives({ stateDir, retainedRoot: root, manifest: withLocal(outsideFile) })).rejects.toThrow(/outside the retained archive root/iu);
    await expect(registerLegacyArchives({ stateDir, retainedRoot: root, manifest: withLocal(join(root, '.dotfile')) })).rejects.toThrow(/dotfile/iu);
    await expect(registerLegacyArchives({ stateDir, retainedRoot: root, manifest: withLocal(join(root, 'link.tar.zst')) })).rejects.toThrow(/ELOOP|symbolic|local archive/iu);
    await expect(registerLegacyArchives({ stateDir, manifest: withLocal(join(root, 'plain.tar.zst')) })).rejects.toThrow(/retained archive root/iu);
    expect(existsSync(join(stateDir, SESSION_ARCHIVE_LEDGER_FILE))).toBe(false);
  });

  it('refuses a path that traverses a symlinked directory inside the root', async () => {
    const root = await makeTemp('sa-l1-symlink-dir-');
    await mkdir(join(root, 'real'));
    await writeFile(join(root, 'real', 'archive.tar.zst'), 'synthetic-zstd-bytes');
    await symlink(join(root, 'real'), join(root, 'alias'));
    const stateDir = await freshStateDir();
    // A directory component that stays inside the root is still never
    // followed: each component is opened with O_NOFOLLOW (MAJOR 12).
    await expect(registerLegacyArchives({
      stateDir,
      retainedRoot: root,
      manifest: manifestOf([entry(KEYS[0]!, { local: { path: join(root, 'alias', 'archive.tar.zst') } })]),
    })).rejects.toThrow(/symlinked directory/iu);
    // The real path is accepted, so the refusal is about the symlink only.
    const direct = await registerLegacyArchives({
      retainedRoot: root,
      stateDir,
      manifest: manifestOf([entry(KEYS[0]!, { local: { path: join(root, 'real', 'archive.tar.zst') } })]),
    });
    expect(direct.archives[0]?.localObserved?.sizeBytes).toBe(statSync(join(root, 'real', 'archive.tar.zst')).size);
  });

  it('refuses a retained archive inside the ledger state directory, even in a plan', async () => {
    const stateDir = await freshStateDir();
    const inside = join(stateDir, 'archive.tar.zst');
    await writeFile(inside, 'synthetic-zstd-bytes');
    const manifest = manifestOf([entry(KEYS[0]!, { local: { path: inside } })]);
    // A plan writes nothing, but it still knows where the ledger lives.
    await expect(planLegacyRegistration({ manifest, retainedRoot: stateDir, stateDir }))
      .rejects.toThrow(/state directory/iu);
  });

  it('reads the retained file through pinned descriptors when the parent is swapped mid-walk', async () => {
    const root = await makeTemp('sa-l1-race-parent-');
    const parent = join(root, 'nested');
    await mkdir(parent);
    const localPath = join(parent, 'archive.tar.zst');
    await writeFile(localPath, 'the retained archive');
    const decoyRoot = await makeTemp('sa-l1-race-decoy-');
    // The decoy is what a pathname-based final open would reach once the
    // parent name points elsewhere: a directory that is not a regular file.
    await mkdir(join(decoyRoot, 'archive.tar.zst'));
    // Deterministic race: the swap lands once the parent descriptor is pinned,
    // so only a final open relative to that descriptor can still reach the
    // retained file (MAJOR 12).
    await expect(observeLocalFile(localPath, new Date().toISOString(), {
      root,
      afterPin: (pinned: string) => {
        if (pinned !== parent) return;
        renameSync(parent, `${parent}-moved`);
        symlinkSync(decoyRoot, parent);
      },
    })).rejects.toThrow(/changed while hashing/iu);
  });

  it('acquires the retained root relative to a pinned anchor, never its pathname', async () => {
    const outer = await makeTemp('sa-l1-anchor-');
    const replaced = join(outer, 'replaced');
    const root = join(replaced, 'root');
    await mkdir(root, { recursive: true });
    const localPath = join(root, 'archive.tar.zst');
    await writeFile(localPath, 'the retained archive');
    const decoy = await makeTemp('sa-l1-anchor-decoy-');
    await mkdir(join(decoy, 'root'));
    await writeFile(join(decoy, 'root', 'archive.tar.zst'), 'not the evidence');
    // Deterministic race on an *ancestor* of the root: it is replaced once it
    // has been pinned. A root opened by absolute pathname would resolve through
    // the substituted name into the decoy and record its digest; only a walk
    // that opens each component inside the descriptor it already holds refuses
    // (MAJOR 12). The intermediate component must be pinned at all, which the
    // pathname-only acquisition never does.
    await expect(observeLocalFile(localPath, new Date().toISOString(), {
      root,
      afterPin: (pinned: string) => {
        if (pinned !== replaced) return;
        renameSync(replaced, `${replaced}-moved`);
        symlinkSync(decoy, replaced);
      },
    })).rejects.toThrow(/changed while hashing|symlinked directory/iu);
  });

  it('closes every pinned descriptor when confinement refuses the final component', async () => {
    const root = await makeTemp('sa-l1-fd-leak-');
    const nested = join(root, 'nested');
    await mkdir(nested);
    const outside = await makeTemp('sa-l1-fd-leak-outside-');
    const secret = join(outside, 'secret.bin');
    await writeFile(secret, 'not evidence');
    await symlink(secret, join(nested, 'link.tar.zst'));
    await mkdir(join(nested, 'directory.tar.zst'));
    const descriptorsInRoot = (): number => readdirSync('/proc/self/fd')
      .filter((entry) => { try { return readlinkSync(`/proc/self/fd/${entry}`).startsWith(root); } catch { return false; } })
      .length;
    expect(descriptorsInRoot()).toBe(0);
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await expect(observeLocalFile(join(nested, 'link.tar.zst'), new Date().toISOString(), { root }))
        .rejects.toThrow(/symlink/iu);
      await expect(observeLocalFile(join(nested, 'directory.tar.zst'), new Date().toISOString(), { root }))
        .rejects.toThrow(/not a regular file/iu);
    }
    // Neither refusal may keep a descriptor pointing inside the root: repeated
    // refused registrations would otherwise exhaust the descriptor table (R4-3).
    expect(descriptorsInRoot()).toBe(0);
  });
});

describe('local observation freshness (MAJOR 11)', () => {
  it('re-hashes a known path instead of reusing the stored observation', async () => {
    const root = await makeTemp('sa-l1-fresh-');
    const localPath = join(root, 'archive.tar.zst');
    await writeFile(localPath, 'first-content');
    const firstSha = await shaOf(localPath);
    const firstSize = statSync(localPath).size;
    const stateDir = await freshStateDir();
    const receipt = (path: string | null) => manifestOf([entry(KEYS[2]!, {
      local: { path },
      plaintext: { compressedSizeBytes: firstSize, compressedSha256: firstSha, compressedSha256Excerpt: null },
    })]);
    const first = await registerLegacyArchives({ manifest: receipt(localPath), stateDir, retainedRoot: root });
    expect(first.archives[0]?.discrepancies).toEqual([]);
    await writeFile(localPath, 'second-content-with-another-length');
    const changedSha = await shaOf(localPath);
    // Same operator evidence, no local.path this time: the stored path is
    // re-observed, not trusted, so the previous observation cannot survive the
    // change.
    const again = await registerLegacyArchives({ manifest: receipt(null), stateDir, retainedRoot: root });
    expect(again.archives[0]?.localObserved?.sha256).toBe(changedSha);
    expect(again.archives[0]?.localObserved?.sizeBytes).toBe(statSync(localPath).size);
    expect(again.archives[0]?.discrepancies.map((item) => item.field)).toEqual(expect.arrayContaining(['compressedSha256', 'compressedSizeBytes']));
  });

  it('records a retained archive that disappeared instead of reusing its observation', async () => {
    const root = await makeTemp('sa-l1-gone-');
    const localPath = join(root, 'archive.tar.zst');
    await writeFile(localPath, 'first-content');
    const stateDir = await freshStateDir();
    const manifest = manifestOf([entry(KEYS[2]!, { local: { path: localPath } })]);
    const first = await registerLegacyArchives({ manifest, stateDir, retainedRoot: root });
    expect(first.archives[0]?.localObserved?.sha256).toBe(await shaOf(localPath));
    await rm(localPath);
    // A vanished archive is recorded as missing evidence; it is neither an
    // abort that keeps the old observation nor a silent success (MAJOR 11).
    const gone = await registerLegacyArchives({ manifest, stateDir, retainedRoot: root });
    expect(gone.archives[0]?.localObserved).toBeNull();
    expect(gone.archives[0]?.missingFields).toContain('local.path');
    expect(gone.archives[0]?.discrepancies).toEqual([
      { field: 'local.path', operatorReported: localPath, localObserved: 'missing' },
    ]);
  });

  it('records a retained archive whose parent directory disappeared as missing', async () => {
    const root = await makeTemp('sa-l1-parent-gone-');
    const parent = join(root, 'nested');
    await mkdir(parent);
    const localPath = join(parent, 'archive.tar.zst');
    await writeFile(localPath, 'first-content');
    const stateDir = await freshStateDir();
    const manifest = manifestOf([entry(KEYS[2]!, { local: { path: localPath } })]);
    const first = await registerLegacyArchives({ manifest, stateDir, retainedRoot: root });
    expect(first.archives[0]?.localObserved?.sha256).toBe(await shaOf(localPath));
    await rm(parent, { recursive: true });
    // A parent directory that no longer exists is missing evidence too: it must
    // not abort the pass and leave the stored observation in place (MAJOR 11).
    const gone = await registerLegacyArchives({ manifest, stateDir, retainedRoot: root });
    expect(gone.archives[0]?.localObserved).toBeNull();
    expect(gone.archives[0]?.missingFields).toContain('local.path');
    expect(gone.archives[0]?.discrepancies).toEqual([
      { field: 'local.path', operatorReported: localPath, localObserved: 'missing' },
    ]);
    expect(ledgerProbe(stateDir)).toHaveLength(1);
  });

  it('records a directory that disappears between inspection and pinning as missing', async () => {
    const root = await makeTemp('sa-l1-parent-race-');
    const parent = join(root, 'nested');
    await mkdir(parent);
    const localPath = join(parent, 'archive.tar.zst');
    await writeFile(localPath, 'first-content');
    await assertConfinedLocalPath(localPath, { root });
    // Deterministic race: the directory disappears once the root descriptor is
    // pinned, so the walk itself meets the vanished component.
    const observed = await observeLocalFile(localPath, new Date().toISOString(), {
      root,
      afterPin: (pinned: string) => { if (pinned === root) rmSync(parent, { recursive: true }); },
    });
    // A genuine disappearance is missing evidence, not a refusal that would
    // leave the previous observation alive (MAJOR 11).
    expect(observed.observation).toBeNull();
    expect(observed.missing).toBe(true);
  });

  it('refuses a directory replaced by a symlink instead of reporting it missing', async () => {
    const root = await makeTemp('sa-l1-parent-swap-');
    const parent = join(root, 'nested');
    await mkdir(parent);
    const localPath = join(parent, 'archive.tar.zst');
    await writeFile(localPath, 'first-content');
    const outside = await makeTemp('sa-l1-parent-swap-outside-');
    await assertConfinedLocalPath(localPath, { root });
    await expect(observeLocalFile(localPath, new Date().toISOString(), {
      root,
      afterPin: (pinned: string) => {
        if (pinned !== root) return;
        renameSync(parent, `${parent}-moved`);
        symlinkSync(outside, parent);
      },
    })).rejects.toThrow(/symlinked directory/iu);
  });

  it('records a file unlinked during hashing as missing, not stale', async () => {
    const root = await makeTemp('sa-l1-unlink-');
    const localPath = join(root, 'archive.tar.zst');
    await writeFile(localPath, Buffer.alloc(512 * 1024, 97));
    let unlinked = false;
    // Deterministic mid-stream unlink: the open descriptor keeps hashing
    // while the name is gone. Unlinking changes the inode ctime, so a
    // metadata comparison that runs first refuses the observation and keeps
    // the previous evidence alive; genuine disappearance must win (MAJOR 11).
    const observed = await observeLocalFile(localPath, new Date().toISOString(), {
      root,
      afterChunk: () => {
        if (unlinked) return;
        unlinked = true;
        unlinkSync(localPath);
      },
    });
    expect(unlinked).toBe(true);
    expect(observed.observation).toBeNull();
    expect(observed.missing).toBe(true);
  });

  it('refuses a directory component that cannot be inspected instead of reporting it missing', async () => {
    const root = await makeTemp('sa-l1-inspect-');
    // A component longer than any filename accepts is a deterministic
    // inspection failure (ENAMETOOLONG), not a disappearance: permission and
    // I/O failures must never become missing evidence (MAJOR 11).
    const localPath = join(root, 'x'.repeat(300), 'archive.tar.zst');
    await expect(observeLocalFile(localPath, new Date().toISOString(), { root }))
      .rejects.toThrow(/cannot be inspected/iu);
  });

  it('refuses when descriptor-relative traversal is unavailable instead of reporting missing', async () => {
    const root = await makeTemp('sa-l1-procfs-');
    const localPath = join(root, 'archive.tar.zst');
    await writeFile(localPath, 'the retained archive');
    // Without /proc/self/fd the descriptor-relative lookups fail as if the
    // archive had vanished; an unsupported environment must fail closed
    // instead of recording missing evidence (R5-2).
    await expect(observeLocalFile(localPath, new Date().toISOString(), {
      root,
      fdDir: join(root, 'no-such-procfs'),
    })).rejects.toThrow(/descriptor-relative traversal requires procfs/iu);
  });

  it('refuses an existing directory without working descriptor entries', async () => {
    const directory = await makeTemp('sa-l1-empty-fds-');
    await expect(observeLocalFile(join(directory, 'archive.tar.zst'), new Date().toISOString(), {
      root: '/', fdDir: directory,
    })).rejects.toThrow(/descriptor-relative traversal requires procfs/iu);
  });

  it('observes a confined absolute path with a dot directory component', async () => {
    const root = await makeTemp('sa-l1-dot-directory-');
    await writeFile(join(root, 'archive.tar.zst'), 'retained');
    const path = `${root}/./archive.tar.zst`;
    await expect(observeLocalFile(path, new Date().toISOString(), { root })).resolves.toMatchObject({
      observation: { path, sizeBytes: 8 }, missing: false,
    });
  });
});

describe('read-only preparation (R3-3)', () => {
  it('prepares against a state directory that does not exist without creating it', async () => {
    const root = await makeTemp('sa-l1-readonly-');
    const stateDir = join(root, 'absent-state');
    const prepared = await captureRegistration({ manifest: manifestOf([entry(KEYS[0]!)]), stateDir });
    expect(prepared.batch.writes).toHaveLength(1);
    // Preparation reads the ledger; it must not create the directory, the
    // encryption key or the database before a commit actually needs them.
    expect(existsSync(stateDir)).toBe(false);
    expect(() => applyCapturedRegistration({ stateDir, prepared })).not.toThrow();
    expect(existsSync(join(stateDir, SESSION_ARCHIVE_LEDGER_FILE))).toBe(true);
    expect(ledgerProbe(stateDir)).toHaveLength(1);
  });

  it('leaves no state behind when a preparation against an absent ledger is abandoned (R3-3)', async () => {
    const root = await makeTemp('sa-l1-abandoned-');
    const retainedRoot = join(root, 'retained');
    await mkdir(retainedRoot);
    const localPath = join(retainedRoot, 'archive.tar.zst');
    await writeFile(localPath, 'synthetic-zstd-bytes');
    const manifest = manifestOf([entry(KEYS[0]!, { local: { path: localPath } })]);
    const stateDir = join(root, 'absent-state');
    const hashing = vi.spyOn(localHash, 'observeLocalFile')
      .mockRejectedValueOnce(new Error('simulated hashing failure'));
    await expect(registerLegacyArchives({ manifest, retainedRoot, stateDir }))
      .rejects.toThrow(/simulated hashing failure/u);
    hashing.mockRestore();
    // Abandoned before any commit: no directory, key, database or lock.
    expect(existsSync(stateDir)).toBe(false);
    const emptyDir = join(root, 'empty-state');
    await mkdir(emptyDir);
    const hashingAgain = vi.spyOn(localHash, 'observeLocalFile')
      .mockRejectedValueOnce(new Error('simulated hashing failure'));
    await expect(registerLegacyArchives({ manifest, retainedRoot, stateDir: emptyDir }))
      .rejects.toThrow(/simulated hashing failure/u);
    hashingAgain.mockRestore();
    expect(readdirSync(emptyDir)).toEqual([]);
    // The abandoned attempts poisoned nothing: a genuine registration from
    // the absent location still commits.
    await expect(registerLegacyArchives({ manifest, retainedRoot, stateDir }))
      .resolves.toMatchObject({ persisted: true });
    expect(ledgerProbe(stateDir)).toHaveLength(1);
  });
});

describe('CLI exit codes (MINOR 20)', () => {
  it('reports an empty status for a missing ledger without creating one', async () => {
    const missing = join(await makeTemp('sa-l1-missing-'), 'no-such-state');
    const status = await cliJson(['session-archive', 'status', '--state-dir', missing, '--json']);
    expect(status.code).toBe(0);
    expect(status.body.archives).toEqual([]);
    expect(existsSync(join(missing, SESSION_ARCHIVE_LEDGER_FILE))).toBe(false);
  });

  it('separates an invalid command from a broken ledger', async () => {
    const stateDir = await freshStateDir();
    await writeFile(join(stateDir, SESSION_ARCHIVE_LEDGER_FILE), '');
    const broken = await cliJson(['session-archive', 'status', '--state-dir', stateDir, '--json']);
    expect(broken.code).toBe(40);
    expect(broken.stderr).toMatch(/ledger key is missing/u);
    const invalid = await cliJson(['session-archive', 'delete-archive', '--state-dir', stateDir]);
    expect(invalid.code).toBe(30);
    expect(invalid.stderr).toMatch(/not available in Lot 1/u);
  });

  it('reports a missing flag as an operator mistake, not a ledger failure', async () => {
    const stateDir = await freshStateDir();
    const missingManifest = await cliJson(['session-archive', 'register-legacy', '--state-dir', stateDir, '--execute']);
    expect(missingManifest.code).toBe(30);
    expect(missingManifest.stderr).toMatch(/requires --manifest/u);
    const missingValue = await cliJson(['session-archive', 'plan', '--manifest']);
    expect(missingValue.code).toBe(30);
    expect(missingValue.stderr).toMatch(/requires a value/u);
  });
});

describe('concurrent registration (N1)', () => {
  it('refuses a write prepared against a snapshot another registration replaced', async () => {
    const stateDir = await freshStateDir();
    const provisional = await captureRegistration({ manifest: manifestOf([entry(KEYS[2]!)]), stateDir });
    // Prepared before the first registration committed: its snapshot is empty.
    const finalising = await captureRegistration({
      stateDir,
      manifest: manifestOf([entry(KEYS[2]!, { remoteReceipt: { ...RECEIPT_V2 } })]),
    });
    applyCapturedRegistration({ stateDir, prepared: provisional });
    expect(() => applyCapturedRegistration({ stateDir, prepared: finalising })).toThrow(/stale snapshot/iu);
    // The first writer's receipt is intact; nothing was overwritten.
    const rows = ledgerProbe(stateDir);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe('ADOPTION_PENDING');
  });

  it('refuses a second provisional finalisation that observed the same snapshot', async () => {
    const stateDir = await freshStateDir();
    await registerLegacyArchives({ manifest: manifestOf([entry(KEYS[2]!)]), stateDir });
    const first = await captureRegistration({ stateDir, manifest: manifestOf([entry(KEYS[2]!, { remoteReceipt: { ...RECEIPT_V2 } })]) });
    const second = await captureRegistration({ stateDir, manifest: manifestOf([entry(KEYS[2]!, { remoteReceipt: { ...RECEIPT_V2 } })]) });
    applyCapturedRegistration({ stateDir, prepared: first });
    // The second write would create a second live identity for one object key.
    expect(() => applyCapturedRegistration({ stateDir, prepared: second })).toThrow(/stale snapshot/iu);
    expect(ledgerProbe(stateDir).filter((row) => row.status === 'ADOPTION_PENDING')).toHaveLength(1);
  });

  it('refuses a stale write that would drop an enrichment of the same identity', async () => {
    const stateDir = await freshStateDir();
    const incomplete = {
      versionId: 'v-1', etag: null, ciphertextSizeBytes: 100,
      ciphertextSha256: null, ciphertextSha256Excerpt: null,
      retentionMode: 'GOVERNANCE', retentionUntil: '2027-12-10',
    };
    const manifest = (etag: string | null) => manifestOf([entry(KEYS[0]!, { remoteReceipt: { ...incomplete, etag } })]);
    await registerLegacyArchives({ manifest: manifest(null), stateDir });
    // Two normal preparations against the same incomplete receipt: only the
    // second one enriches it. The identity never changes, so the archive ids
    // alone cannot see the staleness (N1).
    const stale = await captureRegistration({ manifest: manifest(null), stateDir });
    const enriching = await captureRegistration({ manifest: manifest('"abc"'), stateDir });
    applyCapturedRegistration({ stateDir, prepared: enriching });
    expect(() => applyCapturedRegistration({ stateDir, prepared: stale })).toThrow(/stale snapshot/iu);
    // The enrichment survived: the stale write never overwrote it.
    expect(storedEntry(stateDir, PREFIX + KEYS[0]!)?.remoteReceipt.etag).toBe('"abc"');
  });

  it('refuses a stale contradictory receipt prepared against the same empty snapshot (R4-5)', async () => {
    const stateDir = await freshStateDir();
    openSessionArchiveLedger(stateDir).close();
    const receipt = (etag: string) => manifestOf([entry(KEYS[0]!, {
      remoteReceipt: {
        versionId: 'v-1', etag, ciphertextSizeBytes: 100, ciphertextSha256: null,
        ciphertextSha256Excerpt: null, retentionMode: 'GOVERNANCE', retentionUntil: '2027-12-10',
      },
    })]);
    // Both preparations read the same empty ledger; the second carries a
    // receipt that contradicts the first. Committing it after the first must
    // refuse the stale contradictory observation, not overwrite the receipt.
    const first = await captureRegistration({ manifest: receipt('"abc"'), stateDir });
    const contradictory = await captureRegistration({ manifest: receipt('"def"'), stateDir });
    applyCapturedRegistration({ stateDir, prepared: first });
    expect(() => applyCapturedRegistration({ stateDir, prepared: contradictory })).toThrow(/stale snapshot for .*: the ledger changed/iu);
    expect(storedEntry(stateDir, PREFIX + KEYS[0]!)?.remoteReceipt.etag).toBe('"abc"');
  });

  it('refuses registration against an already inconsistent ledger (R4-5)', async () => {
    const stateDir = await freshStateDir();
    const manifest = manifestOf([entry(KEYS[2]!)]);
    await registerLegacyArchives({ manifest, stateDir });
    const namespaceId = manifest.namespace.namespaceId;
    const objectKey = PREFIX + KEYS[2]!;
    const existing = listExistingArchives(stateDir).find((row) => row.objectKey === objectKey)!;
    // A ledger already holding two active identities for one object key,
    // written behind the invariants: registration must refuse the ambiguous
    // ledger instead of resolving it by row order.
    const rivalId = legacyArchiveId({ namespaceId, objectKey, versionId: 'v-9' });
    const key = storedKey(stateDir);
    const blob = encryptBlob(key, { archiveId: rivalId, namespaceId, objectKey }, {
      ...existing.metadata,
      entry: { ...existing.metadata.entry, remoteReceipt: { ...existing.metadata.entry.remoteReceipt, versionId: 'v-9' } },
    });
    ledgerExec(stateDir, `INSERT INTO archives(archive_id, namespace_id, object_key, version_id, status, completeness, kid, ciphertext_size_bytes, metadata_blob, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      rivalId, namespaceId, objectKey, 'v-9', 'ADOPTION_PENDING', 'UNKNOWN', existing.kid, 100, blob,
      '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    ledgerExec(stateDir, 'INSERT INTO holds(archive_id, kind, deletion_eligible, created_at) VALUES (?, ?, 0, ?)',
      rivalId, 'ADOPTION_HOLD', '2026-01-01T00:00:00.000Z');
    await expect(registerLegacyArchives({ manifest, stateDir })).rejects.toThrow(/holds 2 active identities/iu);
    expect(ledgerProbe(stateDir)).toHaveLength(2);
  });

  it('serializes overlapping header confirmations so no writer leaks its marker (N10-1)', async () => {
    const stateDir = await freshStateDir();
    await registerLegacyArchives({ manifest: manifestOf([entry(KEYS[0]!)]), stateDir });
    const batchOf = (manifest: LegacyAdoptionManifest): ArchiveBatch => {
      const ledger = openSessionArchiveLedger(stateDir);
      try {
        const item = manifest.entries[0]!;
        const observed = archiveRowSnapshot(ledger.findArchives(manifest.namespace.namespaceId, item.objectKey));
        return issue(manifest, stateDir, [{ upsert: upsertOf(manifest, item), observed, observation: absentLocalEvidence() }]);
      } finally { ledger.close(); }
    };
    const batchA = batchOf(manifestOf([entry(KEYS[1]!)]));
    const batchB = batchOf(manifestOf([entry(KEYS[2]!)]));
    const ledgerA = openSessionArchiveLedger(stateDir);
    const ledgerB = openSessionArchiveLedger(stateDir);
    // Writer B starts while A is inside its header confirmation and pauses
    // after committing its confirmation value: the interleaving a ledger-level
    // lock held for the whole confirmation must serialize.
    let writerBError: unknown;
    let triggered = false;
    const writerAConnections = new WeakSet<DatabaseSync>();
    let beginsOnB = 0;
    const originalPrepare = DatabaseSync.prototype.prepare;
    const originalExec = DatabaseSync.prototype.exec;
    vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql: string) {
      const statement = originalPrepare.call(this, sql);
      if (!triggered && sql.includes('wal_checkpoint(FULL)')) {
        triggered = true;
        writerAConnections.add(this);
        try { ledgerB.applyArchives(batchB, new Date().toISOString()); } catch (error) { writerBError = error; }
      }
      return statement;
    });
    vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql: string) {
      if (triggered && !writerAConnections.has(this) && sql === 'BEGIN IMMEDIATE') {
        beginsOnB += 1;
        if (beginsOnB === 2) throw new Error('writer B paused after its marker');
      }
      return originalExec.call(this, sql);
    });
    try {
      expect(() => ledgerA.applyArchives(batchA, new Date().toISOString())).not.toThrow();
    } finally {
      ledgerB.close();
      ledgerA.close();
    }
    expect(String(writerBError)).toMatch(/busy/iu);
    // The ledger format magic is the module's, not any writer's: no writer
    // leaves a value of its own in page 1.
    expect(headerField(stateDir, 'application_id')()).toBe(ledgerModule.SESSION_ARCHIVE_LEDGER_APPLICATION_ID);
    expect(ledgerProbe(stateDir).map((row) => row.object_key).sort()).toEqual([PREFIX + KEYS[0]!, PREFIX + KEYS[1]!].sort());
    expect(existsSync(join(stateDir, 'ledger.sqlite3.lock'))).toBe(false);
  });

  it('refuses a present lock with its path, recorded pid and creation time (item 2)', async () => {
    const stateDir = await freshStateDir();
    await registerLegacyArchives({ manifest: manifestOf([entry(KEYS[0]!)]), stateDir });
    const lockPath = join(stateDir, 'ledger.sqlite3.lock');
    writeFileSync(lockPath, '4242\n2026-01-02T03:04:05.000Z\n0123456789abcdef\n', { mode: 0o600 });
    const refusal = await registerLegacyArchives({ manifest: manifestOf([entry(KEYS[1]!)]), stateDir })
      .then(() => undefined, (error: unknown) => String(error));
    // The busy error names what an operator needs to act offline: the entry,
    // the pid that created it and when.
    expect(refusal).toMatch(/busy/u);
    expect(refusal).toContain(lockPath);
    expect(refusal).toContain('4242');
    expect(refusal).toContain('2026-01-02T03:04:05.000Z');
    // Nothing reclaims it: the entry survives the refusal untouched.
    expect(readFileSync(lockPath, 'utf8')).toBe('4242\n2026-01-02T03:04:05.000Z\n0123456789abcdef\n');
  });

  it('refuses a symlinked lock entry without following it (N12-3)', async () => {
    const stateDir = await freshStateDir();
    await registerLegacyArchives({ manifest: manifestOf([entry(KEYS[0]!)]), stateDir });
    const record = '4242\n2026-01-02T03:04:05.000Z\n0123456789abcdef\n';
    const target = join(stateDir, 'lock-target.txt');
    writeFileSync(target, record, { mode: 0o600 });
    const lockPath = join(stateDir, 'ledger.sqlite3.lock');
    symlinkSync(target, lockPath);
    const refusal = await registerLegacyArchives({ manifest: manifestOf([entry(KEYS[1]!)]), stateDir })
      .then(() => undefined, (error: unknown) => String(error));
    // The diagnostic never follows the link: the target's pid is not named,
    // and the entry is still busy rather than read or reclaimed.
    expect(refusal).toMatch(/busy/u);
    expect(refusal).toMatch(/cannot be read/u);
    expect(refusal).not.toContain('4242');
    expect(readlinkSync(lockPath)).toBe(target);
    expect(readFileSync(target, 'utf8')).toBe(record);
  });

  it('refuses a non-regular lock entry as busy without reading it (N12-3)', async () => {
    const stateDir = await freshStateDir();
    await registerLegacyArchives({ manifest: manifestOf([entry(KEYS[0]!)]), stateDir });
    const lockPath = join(stateDir, 'ledger.sqlite3.lock');
    mkdirSync(lockPath);
    await expect(registerLegacyArchives({ manifest: manifestOf([entry(KEYS[1]!)]), stateDir }))
      .rejects.toThrow(/busy.*cannot be read/iu);
    expect(statSync(lockPath).isDirectory()).toBe(true);
  });

  it('returns busy promptly for a FIFO lock entry instead of blocking on it (N12-3)', async () => {
    const stateDir = await freshStateDir();
    await registerLegacyArchives({ manifest: manifestOf([entry(KEYS[0]!)]), stateDir });
    const lockPath = join(stateDir, 'ledger.sqlite3.lock');
    execFileSync('mkfifo', [lockPath]);
    await expect(registerLegacyArchives({ manifest: manifestOf([entry(KEYS[1]!)]), stateDir }))
      .rejects.toThrow(/busy.*cannot be read/iu);
    expect(statSync(lockPath).isFIFO()).toBe(true);
  });

  it('never reclaims a lock left by a dead pid and recovers offline only (item 2)', async () => {
    const stateDir = await freshStateDir();
    await registerLegacyArchives({ manifest: manifestOf([entry(KEYS[0]!)]), stateDir });
    const lockPath = join(stateDir, 'ledger.sqlite3.lock');
    // A pid no live process can hold: liveness is not authoritative across pid
    // namespaces, so no probe may reclaim this entry (N11-1).
    const record = '2147483646\n2026-01-02T03:04:05.000Z\n0123456789abcdef\n';
    writeFileSync(lockPath, record, { mode: 0o600 });
    await expect(registerLegacyArchives({ manifest: manifestOf([entry(KEYS[1]!)]), stateDir })).rejects.toThrow(/busy/u);
    expect(readFileSync(lockPath, 'utf8')).toBe(record);
    // The documented offline recovery: an operator who verified that no
    // registration runs removes the entry, and the next registration proceeds.
    unlinkSync(lockPath);
    await expect(registerLegacyArchives({ manifest: manifestOf([entry(KEYS[1]!)]), stateDir })).resolves.toMatchObject({ persisted: true });
  });

  it('probes no process liveness at all (item 2)', () => {
    // Reclamation by liveness was deleted, not disabled: no signal probe and no
    // liveness helper remain in the module.
    expect(sessionArchiveSources()).not.toMatch(/processAlive|process\.kill/u);
  });

  it('removes the lock entry it created when initialization fails (item 3)', async () => {
    const stateDir = await freshStateDir();
    fileFaults.lockFsyncFailure = true;
    try {
      await expect(registerLegacyArchives({ manifest: manifestOf([entry(KEYS[0]!)]), stateDir }))
        .rejects.toThrow(/simulated lock fsync failure/u);
    } finally { fileFaults.lockFsyncFailure = false; }
    // The failed initialization left no entry behind, so it cannot block the
    // process that created it.
    expect(existsSync(join(stateDir, 'ledger.sqlite3.lock'))).toBe(false);
    await expect(registerLegacyArchives({ manifest: manifestOf([entry(KEYS[0]!)]), stateDir })).resolves.toMatchObject({ persisted: true });
  });

  it('surfaces an unlink failure when releasing the lock (item 3)', async () => {
    const stateDir = await freshStateDir();
    const handles = holdLedgerHandles(stateDir, true)!;
    const lock = ledgerFiles.acquireLedgerLock(handles.directory, stateDir);
    try {
      // The entry vanished under its holder: release can no longer prove it
      // removed what it created, so it reports that instead of swallowing it.
      unlinkSync(join(stateDir, 'ledger.sqlite3.lock'));
      expect(() => ledgerFiles.releaseLedgerLock(lock)).toThrow(/cannot release the session archive ledger lock/u);
      // The descriptor is closed exactly once, whatever the unlink did.
      expect(() => fstatSync(lock.handle)).toThrow(/EBADF/u);
      // A second release is a no-op: no descriptor number is closed twice.
      expect(() => ledgerFiles.releaseLedgerLock(lock)).not.toThrow();
    } finally {
      ledgerFiles.releaseLedgerLock(lock);
      releaseLedgerHandles(handles);
    }
  });

  it('refuses to unlink a replacement lock entry on release (N12-4)', async () => {
    const stateDir = await freshStateDir();
    const handles = holdLedgerHandles(stateDir, true)!;
    const lock = ledgerFiles.acquireLedgerLock(handles.directory, stateDir);
    try {
      const lockPath = join(stateDir, 'ledger.sqlite3.lock');
      const replacement = '9999\n2026-01-03T00:00:00.000Z\nfedcba9876543210\n';
      unlinkSync(lockPath);
      writeFileSync(lockPath, replacement, { mode: 0o600 });
      // The held descriptor still names the acquired inode: release must
      // refuse the mismatch instead of deleting the replacement entry.
      expect(() => ledgerFiles.releaseLedgerLock(lock)).toThrow(/cannot release the session archive ledger lock/u);
      expect(readFileSync(lockPath, 'utf8')).toBe(replacement);
      expect(() => fstatSync(lock.handle)).toThrow(/EBADF/u);
      expect(() => ledgerFiles.releaseLedgerLock(lock)).not.toThrow();
    } finally {
      try { ledgerFiles.releaseLedgerLock(lock); } catch { /* already released */ }
      releaseLedgerHandles(handles);
    }
  });

  it('leaves a replacement lock entry untouched when initialization cleanup runs (N12-4)', async () => {
    const stateDir = await freshStateDir();
    fileFaults.lockFsyncFailure = true;
    fileFaults.lockInitReplaceEntry = true;
    try {
      await expect(registerLegacyArchives({ manifest: manifestOf([entry(KEYS[0]!)]), stateDir }))
        .rejects.toThrow(/simulated lock fsync failure/u);
    } finally {
      fileFaults.lockFsyncFailure = false;
      fileFaults.lockInitReplaceEntry = false;
    }
    // The entry now at the lock path is not the one initialization created,
    // so its cleanup may not remove it.
    expect(readFileSync(join(stateDir, 'ledger.sqlite3.lock'), 'utf8'))
      .toBe('9998\n2026-01-03T00:00:00.000Z\nfedcba9876543210\n');
  });

  it('preserves the confirmation failure and the lock cleanup failure through registration (N12-6)', async () => {
    const stateDir = await freshStateDir();
    await registerLegacyArchives({ manifest: manifestOf([entry(KEYS[0]!)]), stateDir });
    const lockPath = join(stateDir, 'ledger.sqlite3.lock');
    let checkpoints = 0;
    let removed = false;
    const originalPrepare = DatabaseSync.prototype.prepare;
    vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql: string) {
      const statement = originalPrepare.call(this, sql);
      if (sql.includes('wal_checkpoint(FULL)')) {
        checkpoints += 1;
        // The first checkpoint is the open confirmation; fail the second,
        // inside applyArchives, and take the lock entry away so the cleanup
        // close in its failure handler fails too.
        if (checkpoints === 2 && !removed) {
          removed = true;
          unlinkSync(lockPath);
          Object.defineProperty(statement, 'get', { value: () => ({ busy: 0, log: 5, checkpointed: 3 }) });
        }
      }
      return statement;
    });
    const refusal = await registerLegacyArchives({ manifest: manifestOf([entry(KEYS[1]!)]), stateDir })
      .then(() => undefined, (error: unknown) => String(error));
    vi.restoreAllMocks();
    expect(removed).toBe(true);
    expect(refusal).toMatch(/busy/iu);
    expect(refusal).toMatch(/cannot release the session archive ledger lock/iu);
  });

  it('preserves a preparation failure and its lock cleanup failure (N12-6)', async () => {
    const stateDir = await freshStateDir();
    await registerLegacyArchives({ manifest: manifestOf([entry(KEYS[0]!)]), stateDir });
    const root = await makeTemp('sa-l1-n126-');
    const localPath = join(root, 'archive.tar.zst');
    await writeFile(localPath, 'synthetic-zstd-bytes');
    const lockPath = join(stateDir, 'ledger.sqlite3.lock');
    const hashing = vi.spyOn(localHash, 'observeLocalFile').mockImplementation(async () => {
      try { unlinkSync(lockPath); } catch { /* the entry is already gone */ }
      throw new Error('simulated hashing failure');
    });
    const refusal = await registerLegacyArchives({
      manifest: manifestOf([entry(KEYS[1]!, { local: { path: localPath } })]), retainedRoot: root, stateDir,
    }).then(() => undefined, (error: unknown) => String(error));
    hashing.mockRestore();
    expect(refusal).toMatch(/simulated hashing failure/u);
    expect(refusal).toMatch(/cannot release the session archive ledger lock/u);
  });

  it('reports a failed lock initialization and both of its cleanup failures together (N12-6)', async () => {
    const stateDir = await freshStateDir();
    fileFaults.lockFsyncFailure = true;
    fileFaults.lockUnlinkFailure = true;
    fileFaults.trackCloses = true;
    let refusal: string | undefined;
    try {
      refusal = await registerLegacyArchives({ manifest: manifestOf([entry(KEYS[0]!)]), stateDir })
        .then(() => undefined, (error: unknown) => String(error));
    } finally {
      fileFaults.lockFsyncFailure = false;
      fileFaults.lockUnlinkFailure = false;
      fileFaults.trackCloses = false;
    }
    // The initialization failure stays primary and the removal failure is
    // reported with it: neither replaces the other (N12-6).
    expect(refusal).toMatch(/simulated lock fsync failure/u);
    expect(refusal).toMatch(/simulated unlink failure/u);
    // The remaining cleanup still ran: the descriptor was closed even though
    // the entry could not be removed.
    expect(fileFaults.closed.some((target) => target.endsWith('ledger.sqlite3.lock'))).toBe(true);
  });

  it('reports a close failure and the lock release failure together with the primary cause (N12-6)', async () => {
    const stateDir = await freshStateDir();
    await registerLegacyArchives({ manifest: manifestOf([entry(KEYS[0]!)]), stateDir });
    const root = await makeTemp('sa-l1-n126-');
    const localPath = join(root, 'archive.tar.zst');
    await writeFile(localPath, 'synthetic-zstd-bytes');
    const lockPath = join(stateDir, 'ledger.sqlite3.lock');
    let closing = false;
    const originalClose = DatabaseSync.prototype.close;
    const close = vi.spyOn(DatabaseSync.prototype, 'close').mockImplementation(function (this: DatabaseSync) {
      // Armed by the hashing failure below, so only the write connection this
      // registration is about to close is affected.
      if (closing) throw new Error('simulated close failure');
      return originalClose.call(this);
    });
    const hashing = vi.spyOn(localHash, 'observeLocalFile').mockImplementation(async () => {
      try { unlinkSync(lockPath); } catch { /* the entry is already gone */ }
      closing = true;
      throw new Error('simulated hashing failure');
    });
    let refusal: string | undefined;
    try {
      refusal = await registerLegacyArchives({
        manifest: manifestOf([entry(KEYS[1]!, { local: { path: localPath } })]), retainedRoot: root, stateDir,
      }).then(() => undefined, (error: unknown) => String(error));
    } finally {
      hashing.mockRestore();
      close.mockRestore();
    }
    // The primary cause and both cleanup failures are reported: the close
    // exception does not mask the lock release failure, and neither masks the
    // failure that started the cleanup (N12-6).
    expect(refusal).toMatch(/simulated hashing failure/u);
    expect(refusal).toMatch(/simulated close failure/u);
    expect(refusal).toMatch(/cannot release the session archive ledger lock/u);
  });

  it('reads format eligibility before confirmation and revalidates it after (N12-1, item 4)', async () => {
    const stateDir = await freshStateDir();
    await registerLegacyArchives({ manifest: manifestOf([entry(KEYS[0]!)]), stateDir });
    const prepared: string[] = [];
    const originalPrepare = DatabaseSync.prototype.prepare;
    vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql: string) {
      prepared.push(sql);
      return originalPrepare.call(this, sql);
    });
    let ledger: ReturnType<typeof openSessionArchiveLedger> | undefined;
    try {
      ledger = openSessionArchiveLedger(stateDir, { lockOnOpen: true });
      // Eligibility is refusal-only and runs before the confirmation commits
      // a nonce, so a refused database keeps both header fields; the
      // authoritative format and schema reads are repeated on the confirmed
      // connection after the checkpoint (N12-1, N10-2).
      const confirmed = prepared.findIndex((sql) => sql.includes('wal_checkpoint(FULL)'));
      expect(confirmed).toBeGreaterThanOrEqual(0);
      const decisions = prepared
        .map((sql, index) => ({ sql, index }))
        .filter(({ sql }) => sql.includes('sqlite_master') || sql.includes('PRAGMA main.application_id'));
      expect(decisions.length).toBeGreaterThan(0);
      expect(decisions.some(({ index }) => index < confirmed)).toBe(true);
      for (const marker of ['sqlite_master', 'PRAGMA main.application_id']) {
        expect(decisions.some(({ sql, index }) => sql.includes(marker) && index > confirmed)).toBe(true);
      }
    } finally { ledger?.close(); }
    // The open still reads the ledger it confirmed: the ordering did not
    // replace the schema decision with a constant.
    expect(listExistingArchives(stateDir).map((row) => row.objectKey)).toEqual([PREFIX + KEYS[0]!]);
  });

  it('refuses a format that changes inside the open confirmation without committing the nonce (N12-1)', async () => {
    const stateDir = await freshStateDir();
    await registerLegacyArchives({ manifest: manifestOf([entry(KEYS[0]!)]), stateDir });
    const nonce = headerField(stateDir, 'user_version');
    const before = nonce();
    let injected = false;
    const originalExec = DatabaseSync.prototype.exec;
    vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql: string) {
      // The format changes after every read this open performs outside the
      // confirmation: only the confirmation transaction itself can still
      // refuse it before the nonce is committed.
      if (sql === 'BEGIN IMMEDIATE' && !injected) {
        injected = true;
        ledgerExec(stateDir, 'PRAGMA main.application_id = 9001');
      }
      return originalExec.call(this, sql);
    });
    try {
      expect(() => openSessionArchiveLedger(stateDir, { lockOnOpen: true })).toThrow(/not a session archive ledger/iu);
    } finally { vi.restoreAllMocks(); }
    expect(injected).toBe(true);
    // The refused confirmation wrote nothing: the foreign format stayed and
    // the nonce was never committed (N12-1).
    expect(nonce()).toBe(before);
    expect(headerField(stateDir, 'application_id')()).toBe(9001);
    expect(existsSync(join(stateDir, 'ledger.sqlite3.lock'))).toBe(false);
  });

  it('refuses a format that changes inside a write confirmation without committing another nonce (N12-1)', async () => {
    const stateDir = await freshStateDir();
    await registerLegacyArchives({ manifest: manifestOf([entry(KEYS[0]!)]), stateDir });
    const manifest = manifestOf([entry(KEYS[1]!)]);
    const batch = issue(manifest, stateDir, [{
      upsert: upsertOf(manifest, manifest.entries[0]!), observed: [], observation: absentLocalEvidence(),
    }]);
    // Opened and confirmed against the format this module wrote: the
    // confirmation of the write below is the one a later format change must
    // reach before its nonce commits.
    const ledger = openSessionArchiveLedger(stateDir);
    const nonce = headerField(stateDir, 'user_version');
    const before = nonce();
    let injected = false;
    const originalExec = DatabaseSync.prototype.exec;
    vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql: string) {
      if (sql === 'BEGIN IMMEDIATE' && !injected) {
        injected = true;
        ledgerExec(stateDir, 'PRAGMA main.application_id = 9001');
      }
      return originalExec.call(this, sql);
    });
    try {
      expect(() => ledger.applyArchives(batch, new Date().toISOString())).toThrow(/not a session archive ledger/iu);
    } finally {
      vi.restoreAllMocks();
      ledger.close();
    }
    expect(injected).toBe(true);
    // The write confirmation never committed: the refusal precedes the nonce
    // write, so neither header field moved and the batch wrote nothing
    // (N12-1).
    expect(nonce()).toBe(before);
    expect(headerField(stateDir, 'application_id')()).toBe(9001);
    expect(ledgerProbe(stateDir).map((row) => row.object_key)).toEqual([PREFIX + KEYS[0]!]);
  });

  it('refuses an application id that changes inside the write transaction (N12-2)', async () => {
    const stateDir = await freshStateDir();
    await seedFormatWithoutSchema(stateDir);
    // Seeded format: the magic, and no tables. Eligible, so only the
    // application-id dimension can refuse what follows.
    expect(headerField(stateDir, 'application_id')()).toBe(ledgerModule.SESSION_ARCHIVE_LEDGER_APPLICATION_ID);
    const manifest = manifestOf([entry(KEYS[0]!)]);
    const batch = issue(manifest, stateDir, [{
      upsert: upsertOf(manifest, manifest.entries[0]!), observed: [], observation: absentLocalEvidence(),
    }]);
    const ledger = openSessionArchiveLedger(stateDir);
    let begins = 0;
    let injected = false;
    const originalExec = DatabaseSync.prototype.exec;
    vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql: string) {
      // The first BEGIN IMMEDIATE is the confirmation; the second is the write
      // transaction, where the application id alone changes after every
      // pre-transaction read.
      if (sql === 'BEGIN IMMEDIATE') {
        begins += 1;
        if (begins === 2 && !injected) {
          injected = true;
          ledgerExec(stateDir, 'PRAGMA main.application_id = 0');
        }
      }
      return originalExec.call(this, sql);
    });
    try {
      expect(() => ledger.applyArchives(batch, new Date().toISOString())).toThrow(/stale snapshot/iu);
    } finally {
      vi.restoreAllMocks();
      ledger.close();
    }
    expect(injected).toBe(true);
    // The transaction refused before initializing: the changed application id
    // was not rewritten and no schema was created.
    expect(headerField(stateDir, 'application_id')()).toBe(0);
    expect(ledgerTables(stateDir)).toEqual([]);
  });

  it('refuses a table the write transaction did not observe at open (N12-2)', async () => {
    const stateDir = await freshStateDir();
    await seedFormatWithoutSchema(stateDir);
    const manifest = manifestOf([entry(KEYS[0]!)]);
    const batch = issue(manifest, stateDir, [{
      upsert: upsertOf(manifest, manifest.entries[0]!), observed: [], observation: absentLocalEvidence(),
    }]);
    // The same seeded format, and only the table state changes: the
    // application id stays the magic, so only the schema dimension can refuse
    // the write.
    const ledger = openSessionArchiveLedger(stateDir);
    let begins = 0;
    let injected = false;
    const originalExec = DatabaseSync.prototype.exec;
    vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql: string) {
      if (sql === 'BEGIN IMMEDIATE') {
        begins += 1;
        if (begins === 2 && !injected) {
          injected = true;
          ledgerExec(stateDir, 'CREATE TABLE foreign_marker (id TEXT PRIMARY KEY)');
        }
      }
      return originalExec.call(this, sql);
    });
    try {
      expect(() => ledger.applyArchives(batch, new Date().toISOString())).toThrow(/stale snapshot/iu);
    } finally {
      vi.restoreAllMocks();
      ledger.close();
    }
    expect(injected).toBe(true);
    // The transaction refused before initializing: the table it did not observe
    // survives and the ledger schema was never written.
    expect(ledgerTables(stateDir)).toEqual(['foreign_marker']);
    expect(headerField(stateDir, 'application_id')()).toBe(ledgerModule.SESSION_ARCHIVE_LEDGER_APPLICATION_ID);
  });

  it('reports an incomplete WAL checkpoint as busy, not as a marker mismatch (N10-3)', async () => {
    const stateDir = await freshStateDir();
    await registerLegacyArchives({ manifest: manifestOf([entry(KEYS[0]!)]), stateDir });
    const originalPrepare = DatabaseSync.prototype.prepare;
    vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql: string) {
      const statement = originalPrepare.call(this, sql);
      if (sql.includes('wal_checkpoint(FULL)')) {
        // busy = 0 but the WAL was not fully backfilled: log > checkpointed.
        Object.defineProperty(statement, 'get', { value: () => ({ busy: 0, log: 5, checkpointed: 3 }) });
      }
      return statement;
    });
    await expect(registerLegacyArchives({ manifest: manifestOf([entry(KEYS[1]!)]), stateDir })).rejects.toThrow(/busy/iu);
    // A busy checkpoint never touches page 1, so the format magic survives.
    expect(headerField(stateDir, 'application_id')()).toBe(ledgerModule.SESSION_ARCHIVE_LEDGER_APPLICATION_ID);
  });

  it.each([
    ['a copy shortfall', { busy: 0, log: 5, checkpointed: 3 }],
    ['a count above the WAL log', { busy: 0, log: 5, checkpointed: 6 }],
    ['a busy checkpoint', { busy: 1, log: 5, checkpointed: 5 }],
  ] as const)('judges %s by the exact checkpoint condition (item 5)', async (_label, row) => {
    const stateDir = await freshStateDir();
    await registerLegacyArchives({ manifest: manifestOf([entry(KEYS[0]!)]), stateDir });
    const originalPrepare = DatabaseSync.prototype.prepare;
    vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql: string) {
      const statement = originalPrepare.call(this, sql);
      if (sql.includes('wal_checkpoint(FULL)')) Object.defineProperty(statement, 'get', { value: () => row });
      return statement;
    });
    // Only a complete backfill (`log === -1` or `checkpointed === log`) may be
    // trusted: every other report is busy, never a confirmation mismatch.
    await expect(registerLegacyArchives({ manifest: manifestOf([entry(KEYS[1]!)]), stateDir })).rejects.toThrow(/busy/iu);
  });

  it('keeps the last confirmation nonce and restores nothing (item 1)', async () => {
    const stateDir = await freshStateDir();
    await registerLegacyArchives({ manifest: manifestOf([entry(KEYS[0]!)]), stateDir });
    const nonce = headerField(stateDir, 'user_version');
    const before = nonce();
    expect(before).not.toBe(0);
    // The module owns user_version: the confirmation value is a nonce that is
    // never restored, so a crash right after its commit leaves only that nonce
    // and nothing to recover.
    const originalExec = DatabaseSync.prototype.exec;
    vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql: string) {
      const result = originalExec.call(this, sql);
      if (/^PRAGMA main\.user_version = -?\d+$/u.test(sql)) throw new Error('simulated crash after the confirmation commit');
      return result;
    });
    await expect(registerLegacyArchives({ manifest: manifestOf([entry(KEYS[1]!)]), stateDir })).rejects.toThrow(/simulated crash|stale snapshot/iu);
    vi.restoreAllMocks();
    // No sidecar, no recovery record, no restore path: the next registration
    // simply confirms again, with a nonce that cannot repeat the one it
    // replaces.
    expect(existsSync(join(stateDir, 'ledger.sqlite3.application-id'))).toBe(false);
    await expect(registerLegacyArchives({ manifest: manifestOf([entry(KEYS[1]!)]), stateDir })).resolves.toMatchObject({ persisted: true });
    expect(nonce()).not.toBe(before);
    expect(existsSync(join(stateDir, 'ledger.sqlite3.application-id'))).toBe(false);
  });

  it('excludes zero and both previous header values from the confirmation nonce (N12-5)', async () => {
    const stateDir = await freshStateDir();
    await registerLegacyArchives({ manifest: manifestOf([entry(KEYS[0]!)]), stateDir });
    const dbPath = join(stateDir, SESSION_ARCHIVE_LEDGER_FILE);
    const heldValue = 111111;
    const connectionValue = 222222;
    const accepted = 987654321;
    const raw = new DatabaseSync(dbPath);
    try {
      raw.exec(`PRAGMA main.user_version = ${heldValue}`);
      raw.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
      // The held main file keeps heldValue while the connection-effective
      // value pending in the WAL is already connectionValue: the two
      // previous values differ, so skipping only one of them is visible.
      raw.exec(`PRAGMA main.user_version = ${connectionValue}`);
      expect(readFileSync(dbPath).subarray(60, 64).readInt32BE()).toBe(heldValue);
      const effective = Number((raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
      expect(effective).toBe(connectionValue);
      nonceFaults.queue = [0, heldValue, connectionValue, accepted, accepted + 1, accepted + 2];
      const ledger = openSessionArchiveLedger(stateDir);
      ledger.close();
    } finally {
      nonceFaults.queue.length = 0;
      raw.close();
    }
    expect(headerField(stateDir, 'user_version')()).toBe(accepted);
  });

  it('retains the committed nonce when failure is injected after COMMIT (section 4)', async () => {
    const stateDir = await freshStateDir();
    await registerLegacyArchives({ manifest: manifestOf([entry(KEYS[0]!)]), stateDir });
    const before = headerField(stateDir, 'user_version')();
    let committedNonce: number | undefined;
    let injected = false;
    const originalExec = DatabaseSync.prototype.exec;
    vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql: string) {
      const match = /^PRAGMA main\.user_version = (-?\d+)$/u.exec(sql);
      if (match !== null && !injected) committedNonce = Number(match[1]);
      const result = originalExec.call(this, sql);
      // The failure lands after the confirmation COMMIT has completed, not
      // during the PRAGMA before it: the nonce is already durable.
      if (sql === 'COMMIT' && committedNonce !== undefined && !injected) {
        injected = true;
        throw new Error('simulated crash after the confirmation COMMIT');
      }
      return result;
    });
    await expect(registerLegacyArchives({ manifest: manifestOf([entry(KEYS[1]!)]), stateDir }))
      .rejects.toThrow(/simulated crash/iu);
    vi.restoreAllMocks();
    expect(injected).toBe(true);
    // Immediate retention: the committed nonce is what the header holds now,
    // before any later registration confirms again.
    expect(headerField(stateDir, 'user_version')()).toBe(committedNonce);
    expect(committedNonce).not.toBe(before);
    expect(committedNonce).not.toBe(0);
    await expect(registerLegacyArchives({ manifest: manifestOf([entry(KEYS[1]!)]), stateDir }))
      .resolves.toMatchObject({ persisted: true });
  });
});

describe('prepared-write boundary (R3-2)', () => {
  it('refuses a batch preparation did not issue', async () => {
    const stateDir = await freshStateDir();
    const prepared = await captureRegistration({ manifest: manifestOf([entry(KEYS[0]!)]), stateDir });
    const { writes, manifest } = prepared.batch;
    // A structurally identical batch is not the issued one.
    expect(() => applyCapturedRegistration({ stateDir, prepared: { batch: { stateDir, manifest, writes } } }))
      .toThrow(/issued by preparation/iu);
    expect(() => applyCapturedRegistration({ stateDir, prepared: { batch: { ...prepared.batch } } }))
      .toThrow(/issued by preparation/iu);
    expect(listExistingArchives(stateDir)).toEqual([]);
    // The genuine preparation still commits.
    expect(() => applyCapturedRegistration({ stateDir, prepared })).not.toThrow();
    expect(listExistingArchives(stateDir)).toHaveLength(1);
  });

  it('binds a preparation to the ledger it was issued for', async () => {
    const prepared = await captureRegistration({ manifest: manifestOf([entry(KEYS[0]!)]), stateDir: await freshStateDir() });
    const other = await freshStateDir();
    expect(() => applyCapturedRegistration({ stateDir: other, prepared })).toThrow(/issued for/iu);
    expect(listExistingArchives(other)).toEqual([]);
  });

  it('binds a relative state directory to the location preparation resolved (R4-4)', async () => {
    const baseA = await makeTemp('sa-l1-cwd-a-');
    const baseB = await makeTemp('sa-l1-cwd-b-');
    const previous = process.cwd();
    try {
      process.chdir(baseA);
      const prepared = await captureRegistration({ manifest: manifestOf([entry(KEYS[0]!)]), stateDir: 'state' });
      process.chdir(baseB);
      // The same relative words now name another directory: the preparation
      // was captured against baseA/state and must not commit into baseB/state.
      expect(() => applyCapturedRegistration({ stateDir: 'state', prepared })).toThrow(/issued for/iu);
      expect(existsSync(join(baseB, 'state'))).toBe(false);
    } finally {
      process.chdir(previous);
    }
  });

  it('pins the state directory before the first asynchronous preparation step', async () => {
    const original = await makeTemp('sa-l1-preparation-cwd-');
    const redirected = await makeTemp('sa-l1-changed-cwd-');
    const previous = process.cwd();
    try {
      process.chdir(original);
      const registration = registerLegacyArchives({ manifest: manifestOf([entry(KEYS[0]!)]), stateDir: 'ledger' });
      process.chdir(redirected);
      expect((await registration).persisted).toBe(true);
      expect(listExistingArchives(join(original, 'ledger'))).toHaveLength(1);
      expect(existsSync(join(redirected, 'ledger'))).toBe(false);
    } finally { process.chdir(previous); }
  });

  it('refuses a state directory replaced after preparation (R4-4)', async () => {
    const stateDir = await freshStateDir();
    const prepared = await captureRegistration({ manifest: manifestOf([entry(KEYS[0]!)]), stateDir });
    renameSync(stateDir, `${stateDir}-moved`);
    await mkdir(stateDir);
    // Same address, different directory: textual binding would commit into
    // the replacement; stable identity refuses it as a stale snapshot.
    expect(() => applyCapturedRegistration({ stateDir, prepared })).toThrow(/stale snapshot/iu);
  });

  it('refuses when a ledger appears at an initially absent location (R4-4)', async () => {
    const stateDir = await freshStateDir();
    const prepared = await captureRegistration({ manifest: manifestOf([entry(KEYS[0]!)]), stateDir });
    const ledger = openSessionArchiveLedger(stateDir);
    ledger.close();
    // Preparation observed no ledger file; one appearing before commit —
    // even an empty one with an identical empty snapshot — is not the
    // location preparation captured.
    expect(() => applyCapturedRegistration({ stateDir, prepared })).toThrow(/stale snapshot/iu);
  });

  it('refuses a directory that appears after initial descriptor acquisition found it absent (R4-4)', async () => {
    const stateDir = join(await makeTemp('sa-l1-appear-'), 'state');
    const hold = ledgerFiles.holdLedgerHandles;
    const acquisition = vi.spyOn(ledgerFiles, 'holdLedgerHandles').mockImplementationOnce((dir, create) => {
      const handles = hold(dir, create);
      expect(handles).toBeNull();
      mkdirSync(stateDir);
      return handles;
    });
    try {
      await expect(registerLegacyArchives({ manifest: manifestOf([entry(KEYS[0]!)]), stateDir })).rejects.toThrow(/stale snapshot/iu);
      expect(readdirSync(stateDir)).toEqual([]);
    } finally { acquisition.mockRestore(); }
  });

  it('rejects a disappeared ledger at the direct write boundary even if the new ledger is empty', async () => {
    const stateDir = await freshStateDir();
    openSessionArchiveLedger(stateDir).close();
    const prepared = await captureRegistration({ manifest: manifestOf([entry(KEYS[0]!)]), stateDir });
    const path = join(stateDir, SESSION_ARCHIVE_LEDGER_FILE);
    renameSync(path, `${path}.previous`);
    const replacement = openSessionArchiveLedger(stateDir);
    try {
      expect(() => replacement.applyArchives(prepared.batch, new Date().toISOString())).toThrow(/stale snapshot/iu);
      expect(replacement.listArchives()).toEqual([]);
    } finally { replacement.close(); }
  });

  it('refuses a database substituted between verification and opening (R4-4)', async () => {
    const stateDir = await freshStateDir();
    openSessionArchiveLedger(stateDir).close();
    const dbPath = join(stateDir, SESSION_ARCHIVE_LEDGER_FILE);
    const verified = `${dbPath}.verified`;
    const substitute = `${dbPath}.substitute`;
    await writeFile(substitute, '');
    const acquire = ledgerCrypto.loadOrCreateKey;
    const substitution = vi.spyOn(ledgerCrypto, 'loadOrCreateKey').mockImplementationOnce((...args) => {
      const key = acquire(...args);
      // The database is swapped after it was verified and held, and before
      // SQLite opens it: the connection is refused by its own database report,
      // never attributed by which descriptors appeared (R4-4).
      renameSync(dbPath, verified);
      renameSync(substitute, dbPath);
      return key;
    });
    try {
      expect(() => openSessionArchiveLedger(stateDir)).toThrow(/stale snapshot/iu);
      // Neither file received a write: the substitute was never opened.
      expect(statSync(dbPath).size).toBe(0);
      expect(statSync(verified).size).toBe(0);
    } finally {
      substitution.mockRestore();
      renameSync(dbPath, substitute);
      renameSync(verified, dbPath);
    }
    expect(listExistingArchives(stateDir)).toEqual([]);
  });

  it('refuses a SQLite handle opened during a substitution even when the pathname is restored (R4-4)', async () => {
    const stateDir = await freshStateDir();
    openSessionArchiveLedger(stateDir).close();
    const dbPath = join(stateDir, SESSION_ARCHIVE_LEDGER_FILE);
    const verified = `${dbPath}.verified`;
    const substitute = `${dbPath}.substitute`;
    await writeFileSync(substitute, '');
    const verifiedBinding = captureLedgerBinding(stateDir);
    const snapshot = ledgerFiles.connectionDescriptors;
    const bind = ledgerFiles.bindConnectionDescriptor;
    vi.spyOn(ledgerFiles, 'connectionDescriptors').mockImplementationOnce(() => {
      const before = snapshot();
      // Substituted after the pre-open snapshot, before SQLite opens: the
      // connection is established while the pathname names the substitute.
      renameSync(dbPath, verified);
      renameSync(substitute, dbPath);
      return before;
    });
    vi.spyOn(ledgerFiles, 'bindConnectionDescriptor').mockImplementationOnce((...args: Parameters<typeof bind>) => {
      renameSync(dbPath, substitute);
      renameSync(verified, dbPath);
      // The pathname is restored before connection verification completes:
      // entry and binding checks alone would now pass, so only attributing
      // the connection itself can still refuse this open.
      expect(captureLedgerBinding(stateDir)).toEqual(verifiedBinding);
      return bind(...args);
    });
    try {
      expect(() => openSessionArchiveLedger(stateDir)).toThrow(/stale snapshot/iu);
      expect(statSync(substitute).size).toBe(0);
    } finally {
      vi.restoreAllMocks();
      if (!existsSync(dbPath) && existsSync(verified)) {
        renameSync(verified, dbPath);
      }
      if (existsSync(verified)) {
        renameSync(dbPath, substitute);
        renameSync(verified, dbPath);
      }
    }
    expect(listExistingArchives(stateDir)).toEqual([]);
  });

  it('refuses registration on a substitute inode even when SQLite reports the verified pathname (R4-4)', async () => {
    const stateDir = await freshStateDir();
    await registerLegacyArchives({ manifest: manifestOf([entry(KEYS[0]!)]), stateDir });
    const path = join(stateDir, SESSION_ARCHIVE_LEDGER_FILE);
    const verified = `${path}.verified`;
    const substitute = `${path}.substitute`;
    copyFileSync(path, substitute);
    const binding = captureLedgerBinding(stateDir);
    const original = ledgerProbe(stateDir);
    let unrelated: number | undefined;
    beforeSqliteWriteOpen = (reportedPath) => {
      expect(reportedPath).toBe(path);
      // Model an unrelated descriptor acquired during SQLite construction.
      unrelated = openSync(path, 'r');
      renameSync(path, verified);
      renameSync(substitute, path);
      return () => {
        renameSync(path, substitute);
        renameSync(verified, path);
        expect(captureLedgerBinding(stateDir)).toEqual(binding);
      };
    };
    try {
      await expect(registerLegacyArchives({ manifest: manifestOf([entry(KEYS[1]!)]), stateDir }))
        .rejects.toThrow(/stale snapshot: could not verify SQLite header write.*held database header did not contain the confirmation value/iu);
    } finally {
      beforeSqliteWriteOpen = undefined;
      if (unrelated !== undefined) closeSync(unrelated);
    }
    // The held file's committed content is untouched: the connection's write
    // landed on the substitute instead, which is exactly why it was refused.
    expect(ledgerProbe(stateDir)).toEqual(original);
    const replacement = new DatabaseSync(substitute, { readOnly: true });
    try {
      expect(replacement.prepare('PRAGMA application_id').get()).toEqual({ application_id: ledgerModule.SESSION_ARCHIVE_LEDGER_APPLICATION_ID });
      expect(replacement.prepare('SELECT count(*) AS count FROM archives').get()).toEqual({ count: original.length });
    } finally { replacement.close(); }
  });

  it('refuses a database created concurrently instead of adopting it (exclusive creation)', async () => {
    const stateDir = await freshStateDir();
    const prepared = await captureRegistration({ manifest: manifestOf([entry(KEYS[0]!)]), stateDir });
    const dbPath = join(stateDir, SESSION_ARCHIVE_LEDGER_FILE);
    const hold = ledgerFiles.holdLedgerHandles;
    const concurrent = vi.spyOn(ledgerFiles, 'holdLedgerHandles').mockImplementationOnce((dir, create) => {
      const handles = hold(dir, create);
      // Another writer creates the database after absence was verified and
      // before this open creates it: adopting it would write into a foreign
      // ledger chosen by the race winner, not by this preparation.
      writeFileSync(dbPath, '');
      return handles;
    });
    // The direct write boundary carries no expected binding: only exclusive
    // creation stands between this open and the foreign file. Opening or
    // applying must refuse it, and the foreign file must stay untouched.
    let ledger: ReturnType<typeof openSessionArchiveLedger> | undefined;
    try {
      expect(() => {
        ledger = openSessionArchiveLedger(stateDir);
        ledger.applyArchives(prepared.batch, new Date().toISOString());
      }).toThrow(/stale snapshot/iu);
    } finally {
      concurrent.mockRestore();
      ledger?.close();
    }
    expect(statSync(dbPath).size).toBe(0);
  });

  it('distinguishes ledger inspection errors from genuine absence', async () => {
    const root = await makeTemp('sa-l1-inspect-ledger-');
    expect(() => captureLedgerBinding(join(root, 'x'.repeat(300)))).toThrow(/cannot inspect.*ledger/iu);
  });

  it('refuses a batch that repeats an object key or an identity', async () => {
    const stateDir = await freshStateDir();
    const manifest = manifestOf([entry(KEYS[0]!)]);
    const prepared = await captureRegistration({ manifest, stateDir });
    const write = prepared.batch.writes[0]!;
    const ledger = openSessionArchiveLedger(stateDir);
    try {
      expect(() => ledger.applyArchives(issue(manifest, stateDir, [write, write]), new Date().toISOString()))
        .toThrow(/two writes/iu);
    } finally { ledger.close(); }
    expect(listExistingArchives(stateDir)).toEqual([]);
  });

  it('enforces receipt preservation without a caller callback', async () => {
    const stateDir = await freshStateDir();
    const receipt = {
      versionId: 'v-1', etag: '"abc"', ciphertextSizeBytes: 100,
      ciphertextSha256: 'a'.repeat(64), ciphertextSha256Excerpt: null,
      retentionMode: 'GOVERNANCE', retentionUntil: '2027-12-10',
    };
    const manifest = manifestOf([entry(KEYS[0]!, { remoteReceipt: receipt })]);
    await registerLegacyArchives({ manifest, stateDir });
    // A second writer whose own manifest carries the contradicting receipt: the
    // ledger re-reads what it already holds instead of trusting the write.
    const forgedManifest = manifestOf([entry(KEYS[0]!, { remoteReceipt: { ...receipt, etag: '"def"' } })]);
    const forged = upsertOf(forgedManifest, forgedManifest.entries[0]!);
    const ledger = openSessionArchiveLedger(stateDir);
    try {
      const observed = archiveRowSnapshot(ledger.findArchives(forged.namespaceId, forged.objectKey));
      expect(() => ledger.applyArchives(issue(forgedManifest, stateDir, [{ upsert: forged, observed, observation: absentLocalEvidence() }]), new Date().toISOString()))
        .toThrow(/etag differs from the registered receipt/iu);
    } finally { ledger.close(); }
    expect(storedEntry(stateDir, PREFIX + KEYS[0]!)?.remoteReceipt.etag).toBe('"abc"');
  });

  it('refuses a write whose declared observation contradicts its evidence', async () => {
    const stateDir = await freshStateDir();
    const root = await makeTemp('sa-l1-retained-');
    const path = join(root, 'archive.tar.zst');
    await writeFile(path, 'an archive');
    // Only hashing mints evidence, so the contradicting observation is a real
    // one: the file hashes to its own digest, the receipt claims b…, and the
    // write records no discrepancy (R3-2).
    const preparation = fixtureAuthority({ confinement: await confinementContext(root, []), ledger: captureLedgerBinding(stateDir) });
    const hashed = await observeLocalFile(path, new Date().toISOString(), { root, preparation });
    const localObserved = hashed.observation;
    expect(localObserved).not.toBeNull();
    const manifest = manifestOf([entry(KEYS[0]!)]);
    const declared: LegacyAdoptionEntry = {
      ...manifest.entries[0]!,
      plaintext: { compressedSizeBytes: localObserved!.sizeBytes, compressedSha256: 'b'.repeat(64), compressedSha256Excerpt: null },
      local: { path },
      provenance: { receiptRefs: ['operator'], evidenceLevels: ['OPERATOR_REPORTED', 'LOCAL_OBSERVED'] },
    };
    const upsert = upsertOf(manifest, declared);
    const ledger = openSessionArchiveLedger(stateDir);
    try {
      const write: ArchiveWrite = {
        upsert: {
          ...upsert,
          metadata: { ...upsert.metadata, localObserved, discrepancies: [], missingFields: missingFieldsOf(declared, localObserved) },
        },
        observed: [],
        observation: hashed.provenance,
      };
      expect(() => ledger.applyArchives(issue(manifestOf([declared]), stateDir, [write], preparation), new Date().toISOString()))
        .toThrow(/discrepancies/iu);
    } finally { ledger.close(); }
    expect(listExistingArchives(stateDir)).toEqual([]);
  });

  it('refuses an observation no hashing produced', async () => {
    const stateDir = await freshStateDir();
    const manifest = manifestOf([entry(KEYS[0]!)]);
    // Internally consistent: the operator digest is exactly the one the write
    // declares, and no discrepancy is recorded, so every derived field agrees.
    // Nothing but a proof of hashing can refuse it (R3-2).
    const forged: StoredLocalObservation = {
      path: '/retained/archive.tar.zst', sizeBytes: 5, sha256: 'a'.repeat(64),
      dev: '1', ino: '2', mode: 0o644, mtimeNs: '1', ctimeNs: '1', observedAt: new Date().toISOString(),
    };
    const declared: LegacyAdoptionEntry = {
      ...manifest.entries[0]!,
      plaintext: { compressedSizeBytes: 5, compressedSha256: forged.sha256, compressedSha256Excerpt: null },
      local: { path: forged.path },
      provenance: { receiptRefs: ['operator'], evidenceLevels: ['OPERATOR_REPORTED', 'LOCAL_OBSERVED'] },
    };
    const upsert = upsertOf(manifest, declared);
    const write: ArchiveWrite = {
      upsert: {
        ...upsert,
        metadata: { ...upsert.metadata, localObserved: forged, discrepancies: [], missingFields: missingFieldsOf(declared, forged) },
      },
      observed: [],
      // The absent-evidence token proves another observation than this write records.
      observation: absentLocalEvidence(),
    };
    const ledger = openSessionArchiveLedger(stateDir);
    try {
      expect(() => ledger.applyArchives(issue(manifestOf([declared]), stateDir, [write]), new Date().toISOString()))
        .toThrow(/hashed/iu);
    } finally { ledger.close(); }
    expect(listExistingArchives(stateDir)).toEqual([]);
  });

  it('refuses a provenance token copied outside the hashing code', async () => {
    const stateDir = await freshStateDir();
    const manifest = manifestOf([entry(KEYS[0]!)]);
    const genuine = absentLocalEvidence();
    // A structurally identical token is not one of the minted ones: the
    // registry is module-private, so only hashing can authorise a write.
    const copied: ObservationProvenance = {
      [OBSERVATION_PROVENANCE]: 'absent', path: null, sha256: null, sizeBytes: null,
      dev: null, ino: null, mode: null, mtimeNs: null, ctimeNs: null, observedAt: null, missing: false,
    };
    expect(copied).toEqual(genuine);
    const ledger = openSessionArchiveLedger(stateDir);
    try {
      const write: ArchiveWrite = { upsert: upsertOf(manifest, manifest.entries[0]!), observed: [], observation: copied };
      expect(() => ledger.applyArchives(issue(manifest, stateDir, [write]), new Date().toISOString()))
        .toThrow(/hashed/iu);
    } finally { ledger.close(); }
    expect(listExistingArchives(stateDir)).toEqual([]);
  });

  it('refuses an observation whose filesystem metadata was altered after hashing', async () => {
    const stateDir = await freshStateDir();
    const root = await makeTemp('sa-l1-meta-');
    const path = join(root, 'archive.tar.zst');
    await writeFile(path, 'an archive');
    const hashed = await observeLocalFile(path, new Date().toISOString(), { root });
    expect(hashed.observation).not.toBeNull();
    // Digest and size still agree, so every derived field is consistent:
    // only a token bound to the complete observation can refuse the altered
    // dev, ino, mode and timestamps (MAJOR 10).
    const tampered: StoredLocalObservation = {
      ...hashed.observation!, dev: '999999', ino: '888888', mode: 0o777, mtimeNs: '1', ctimeNs: '2',
    };
    const manifest = manifestOf([entry(KEYS[0]!)]);
    const declared: LegacyAdoptionEntry = {
      ...manifest.entries[0]!,
      plaintext: { compressedSizeBytes: tampered.sizeBytes, compressedSha256: tampered.sha256, compressedSha256Excerpt: null },
      local: { path },
      provenance: { receiptRefs: ['operator'], evidenceLevels: ['OPERATOR_REPORTED', 'LOCAL_OBSERVED'] },
    };
    const upsert = upsertOf(manifest, declared);
    const write: ArchiveWrite = {
      upsert: { ...upsert, metadata: { ...upsert.metadata, localObserved: tampered, discrepancies: [], missingFields: missingFieldsOf(declared, tampered) } },
      observed: [], observation: hashed.provenance,
    };
    expect(() => issue(manifestOf([declared]), stateDir, [write])).toThrow(/not the one this registration hashed/iu);
  });

  it('refuses to issue a batch for a manifest phase A does not accept', async () => {
    const stateDir = await freshStateDir();
    const typed = {
      schema: 'legacy-adoption-v1',
      namespace: { namespaceId: 'ns-typed', bucket: 'sentropic-session-archive', prefix: PREFIX },
      entries: [entry(KEYS[0]!, {
        provenance: { receiptRefs: ['operator'], evidenceLevels: ['OPERATOR_REPORTED', 'REMOTE_VERIFIED'] },
      })],
    } as unknown as LegacyAdoptionManifest;
    // Issuance is not a way around phase-A validation (R3-2, N6).
    expect(() => issue(typed, stateDir, [])).toThrow(/REMOTE_VERIFIED/iu);
  });

  it('copies and freezes an issued batch so a caller cannot rewrite it', async () => {
    const stateDir = await freshStateDir();
    const manifest = manifestOf([entry(KEYS[0]!)]);
    const upsert = upsertOf(manifest, manifest.entries[0]!);
    // A frozen shell whose mutable child is still shared with the caller: a
    // deep freeze that stops at frozen objects leaves that child alive (R3-2).
    const discrepancies: StoredDiscrepancy[] = [];
    const write: ArchiveWrite = {
      upsert: { ...upsert, metadata: Object.freeze({ ...upsert.metadata, discrepancies }) },
      observed: [], observation: absentLocalEvidence(),
    };
    const batch = issue(manifest, stateDir, [write]);
    discrepancies.push({ field: 'injected', operatorReported: 'x', localObserved: 'y' });
    expect(batch.writes[0]!.upsert.metadata.discrepancies).toEqual([]);
    expect(Object.isFrozen(batch.writes[0]!.upsert.metadata.discrepancies)).toBe(true);
    // Every level of the batch is immutable, not only the top object.
    expect(() => { (batch.writes[0]!.upsert as { objectKey: string }).objectKey = 'rewritten'; }).toThrow(TypeError);
    expect(batch.writes[0]!.upsert.objectKey).toBe(PREFIX + KEYS[0]!);
  });

  it('refuses a write the issued manifest never prepared', async () => {
    const stateDir = await freshStateDir();
    const manifest = manifestOf([entry(KEYS[0]!)]);
    await registerLegacyArchives({ manifest, stateDir });
    // Same receipt, same identity: only a placement the manifest never
    // describes differs, so every other ledger check passes (R3-2).
    const tampered: LegacyAdoptionEntry = {
      ...manifest.entries[0]!, placement: { sourceRoot: null, sessionIds: ['session-not-in-the-manifest'] },
    };
    const upsert = upsertOf(manifest, tampered);
    const ledger = openSessionArchiveLedger(stateDir);
    try {
      const observed = archiveRowSnapshot(ledger.findArchives(upsert.namespaceId, upsert.objectKey));
      expect(() => ledger.applyArchives(issue(manifest, stateDir, [{ upsert, observed, observation: absentLocalEvidence() }]), new Date().toISOString()))
        .toThrow(/phase-A entry/iu);
    } finally { ledger.close(); }
    expect(listExistingArchives(stateDir)).toHaveLength(1);
  });

  it('refuses a lifecycle state phase A may not persist', async () => {
    const stateDir = await freshStateDir();
    const manifest = manifestOf([entry(KEYS[0]!)]);
    const ledger = openSessionArchiveLedger(stateDir);
    try {
      const write = { upsert: upsertOf(manifest, manifest.entries[0]!, 'CLEANUP_FENCED'), observed: [], observation: absentLocalEvidence() };
      expect(() => ledger.applyArchives(issue(manifest, stateDir, [write]), new Date().toISOString()))
        .toThrow(/lifecycle state CLEANUP_FENCED/iu);
    } finally { ledger.close(); }
    expect(listExistingArchives(stateDir)).toEqual([]);
  });
});

describe('ledger identity anchors (R4-4, R7-1)', () => {
  // The acquisition spies below observe module functions; left installed they
  // would stay visible to later suites in this file.
  afterEach(() => { vi.restoreAllMocks(); });
  /** Point the ledger pathname at a directory holding another ledger's key,
   * run `use`, then put the verified directory back where it was. */
  const duringSubstitution = <T>(stateDir: string, foreignKey: Buffer, use: () => T): T => {
    const held = `${stateDir}-held`;
    renameSync(stateDir, held);
    mkdirSync(stateDir);
    writeFileSync(join(stateDir, 'ledger.key'), foreignKey, { mode: 0o600 });
    try { return use(); } finally {
      rmSync(stateDir, { recursive: true, force: true });
      renameSync(held, stateDir);
    }
  };

  it('acquires the ledger key through the verified directory, never its pathname (R7-1)', async () => {
    const stateDir = await freshStateDir();
    const foreign = await freshStateDir();
    await registerLegacyArchives({ manifest: manifestOf([entry(KEYS[0]!)]), stateDir: foreign });
    const foreignKey = readFileSync(join(foreign, 'ledger.key'));
    const acquire = ledgerCrypto.loadOrCreateKey;
    const substitution = vi.spyOn(ledgerCrypto, 'loadOrCreateKey').mockImplementation((...args) =>
      duringSubstitution(stateDir, foreignKey, () => acquire(...args)));
    try {
      await expect(registerLegacyArchives({ manifest: manifestOf([entry(KEYS[0]!)]), stateDir }))
        .resolves.toMatchObject({ persisted: true });
    } finally { substitution.mockRestore(); }
    // Reopening decrypts the metadata, so the key beside the database is the
    // key that encrypted it: the substitution never supplied the ledger key.
    expect(listExistingArchives(stateDir)).toHaveLength(1);
    expect(readFileSync(join(stateDir, 'ledger.key'))).not.toEqual(foreignKey);
  });

  it('acquires the key and the database through one held directory (R7-1)', async () => {
    const stateDir = await freshStateDir();
    const foreign = await freshStateDir();
    await registerLegacyArchives({ manifest: manifestOf([entry(KEYS[0]!)]), stateDir: foreign });
    const foreignKey = readFileSync(join(foreign, 'ledger.key'));
    const handles = holdLedgerHandles(stateDir, false);
    expect(handles).not.toBeNull();
    try {
      let replacementKey: Buffer | undefined;
      const key = duringSubstitution(stateDir, foreignKey, () => {
        const created = loadOrCreateKey(handles!.directory, true);
        replacementKey = readFileSync(join(stateDir, 'ledger.key'));
        return created;
      });
      // The key was created inside the directory the descriptor holds; the
      // replacement's foreign key was neither read nor rewritten.
      expect(replacementKey).toEqual(foreignKey);
      expect(key.material).not.toEqual(Buffer.from(foreignKey.toString('utf8').trim(), 'base64'));
      expect(readFileSync(anchoredName(handles!.directory, 'ledger.key'), 'utf8')).toBe(`${key.material.toString('base64')}\n`);
    } finally { releaseLedgerHandles(handles); }
  });

  it('holds one verified descriptor set from preparation until persistence (R4-4)', async () => {
    const stateDir = await freshStateDir();
    await registerLegacyArchives({ manifest: manifestOf([entry(KEYS[0]!)]), stateDir });
    const acquisitions: Array<{ create: boolean; handles: LedgerHandles | null }> = [];
    const hold = ledgerFiles.holdLedgerHandles;
    vi.spyOn(ledgerFiles, 'holdLedgerHandles').mockImplementation((dir, create) => {
      const handles = hold(dir, create);
      acquisitions.push({ create, handles });
      return handles;
    });
    const keyHandles: number[] = [];
    const acquire = ledgerCrypto.loadOrCreateKey;
    vi.spyOn(ledgerCrypto, 'loadOrCreateKey').mockImplementation((...args) => {
      keyHandles.push((args[0] as unknown as { handle: number }).handle);
      return acquire(...args);
    });
    await registerLegacyArchives({ manifest: manifestOf([entry(KEYS[1]!)]), stateDir });
    // One acquisition serves both phases: preparation retains the descriptors
    // and persistence re-verifies them instead of resolving the pathname again,
    // so the single key read — one connection for preparation and persistence
    // (N10-2) — opens the same held directory.
    expect(acquisitions).toHaveLength(1);
    expect(acquisitions[0]).toMatchObject({ create: false });
    expect(keyHandles).toHaveLength(1);
    expect(keyHandles.every((handle) => handle === acquisitions[0]!.handles!.directory.handle)).toBe(true);
    expect(listExistingArchives(stateDir)).toHaveLength(2);
  });

  it('releases held descriptors exactly once, so a repeated close cannot close a reused number', async () => {
    const stateDir = await freshStateDir();
    openSessionArchiveLedger(stateDir).close();
    const sentinels: number[] = [];
    const occupy = (numbers: readonly number[]): void => {
      // Fill descriptor numbers until both freed numbers are reused by live
      // sentinel files: a repeated release that closes by number would then
      // close a sentinel, which fstatSync below would expose.
      while (!numbers.every((n) => sentinels.includes(n)) && sentinels.length < 128) {
        sentinels.push(openSync(join(stateDir, 'sentinel'), 'w'));
      }
      expect(numbers.every((n) => sentinels.includes(n))).toBe(true);
    };
    const assertLive = (): void => {
      for (const fd of sentinels) expect(fstatSync(fd).isFile()).toBe(true);
    };
    try {
      const handles = holdLedgerHandles(stateDir, false)!;
      const heldNumbers = [handles.directory.handle, handles.database!.handle];
      releaseLedgerHandles(handles);
      occupy(heldNumbers);
      releaseLedgerHandles(handles);
      releaseLedgerHandles(handles);
      assertLive();
      // The ledger must retry a failed SQLite close after releasing its held
      // descriptors, then leave reused descriptor numbers alone.
      let captured: LedgerHandles | null = null;
      const hold = ledgerFiles.holdLedgerHandles;
      const spy = vi.spyOn(ledgerFiles, 'holdLedgerHandles').mockImplementation((dir, create) => {
        captured = hold(dir, create);
        return captured;
      });
      const failing = openSessionArchiveLedger(stateDir);
      spy.mockRestore();
      const heldByFailing = [captured!.directory.handle, captured!.database!.handle];
      const boom = vi.spyOn(DatabaseSync.prototype, 'close').mockImplementationOnce(() => { throw new Error('close failed'); });
      try {
        expect(() => failing.close()).toThrow(/close failed/iu);
        occupy(heldByFailing);
        expect(() => failing.close()).not.toThrow();
        expect(() => failing.close()).not.toThrow();
        expect(boom).toHaveBeenCalledTimes(2);
        assertLive();
      } finally {
        const connection = boom.mock.contexts[0] as DatabaseSync | undefined;
        const sqliteClosed = boom.mock.results.some((result) => result.type === 'return');
        boom.mockRestore();
        if (!sqliteClosed) connection?.close();
      }
    } finally {
      for (const fd of sentinels) { try { closeSync(fd); } catch { /* already closed */ } }
    }
  });

  it('derives the initial ledger binding from descriptors held before asynchronous preparation (R4-4)', async () => {
    const stateDir = await freshStateDir();
    openSessionArchiveLedger(stateDir).close();
    const order: string[] = [];
    const heldHandles: LedgerHandles[] = [];
    const hold = ledgerFiles.holdLedgerHandles;
    const holdSpy = vi.spyOn(ledgerFiles, 'holdLedgerHandles').mockImplementation((dir, create) => {
      order.push('hold');
      const handles = hold(dir, create);
      if (handles !== null) heldHandles.push(handles);
      return handles;
    });
    const confinement = localHash.confinementContext;
    const confinementSpy = vi.spyOn(localHash, 'confinementContext').mockImplementation((...args: Parameters<typeof confinement>) => {
      order.push('confinement');
      return confinement(...args);
    });
    let prepared: { batch: ArchiveBatch };
    try {
      prepared = await captureRegistration({ manifest: manifestOf([entry(KEYS[0]!)]), stateDir });
    } finally {
      holdSpy.mockRestore();
      confinementSpy.mockRestore();
    }
    // The descriptors are held before the first asynchronous step, so the
    // inodes they name cannot be freed and reused during preparation: the
    // binding is derived from them, never re-read from the pathname.
    expect(order.indexOf('hold')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('hold')).toBeLessThan(order.indexOf('confinement'));
    const { ledger } = assertArchivePreparation(prepared.batch);
    expect(ledger.directoryId).toBe(heldHandles[0]!.directory.identity);
    expect(ledger.ledgerId).toBe(heldHandles[0]!.database!.identity);
  });
});

describe('provenance binding (R3-2, N6, MAJOR 10)', () => {
  const declaredFor = (base: LegacyAdoptionEntry, path: string, observed: StoredLocalObservation | null): LegacyAdoptionEntry => ({
    ...base,
    plaintext: observed === null
      ? base.plaintext
      : { compressedSizeBytes: observed.sizeBytes, compressedSha256: observed.sha256, compressedSha256Excerpt: null },
    local: { path },
    provenance: {
      receiptRefs: ['operator'],
      evidenceLevels: observed === null ? ['OPERATOR_REPORTED'] : ['OPERATOR_REPORTED', 'LOCAL_OBSERVED'],
    },
  });
  const writeFor = (manifest: LegacyAdoptionManifest, declared: LegacyAdoptionEntry, observed: StoredLocalObservation | null, token: ObservationProvenance): ArchiveWrite => {
    const upsert = upsertOf(manifest, declared);
    return {
      upsert: {
        ...upsert,
        metadata: {
          ...upsert.metadata, localObserved: observed,
          discrepancies: discrepanciesOf(declared, { observation: observed, missing: observed === null }),
          missingFields: missingFieldsOf(declared, observed),
        },
      },
      observed: [], observation: token,
    };
  };

  it('refuses absent evidence for a required local observation', async () => {
    const stateDir = await freshStateDir();
    const root = await makeTemp('sa-l1-absent-');
    const path = join(root, 'archive.tar.zst');
    await writeFile(path, 'an archive');
    const manifest = manifestOf([entry(KEYS[0]!)]);
    const declared = declaredFor(manifest.entries[0]!, path, null);
    const write = writeFor(manifest, declared, null, absentLocalEvidence());
    const preparation = fixtureAuthority({ confinement: await confinementContext(root, []), ledger: captureLedgerBinding(stateDir) });
    // The absent token proves nothing was hashed, yet the entry requires a
    // retained archive: only this preparation's hashing can satisfy it.
    expect(() => issue(manifestOf([declared]), stateDir, [write], preparation))
      .toThrow(/no hashed observation from this preparation/iu);
  });

  it('refuses a genuine token replayed from another preparation after the file changed', async () => {
    const stateDir = await freshStateDir();
    const root = await makeTemp('sa-l1-replay-');
    const path = join(root, 'archive.tar.zst');
    await writeFile(path, 'first-content');
    const first = fixtureAuthority({ confinement: await confinementContext(root, []), ledger: captureLedgerBinding(stateDir) });
    const hashed = await observeLocalFile(path, new Date().toISOString(), { root, preparation: first });
    expect(hashed.observation).not.toBeNull();
    await writeFile(path, 'second-content-with-another-length');
    const manifest = manifestOf([entry(KEYS[0]!)]);
    const declared = declaredFor(manifest.entries[0]!, path, hashed.observation);
    const write = writeFor(manifest, declared, hashed.observation, hashed.provenance);
    const second = fixtureAuthority({ confinement: await confinementContext(root, []), ledger: captureLedgerBinding(stateDir) });
    expect(() => issue(manifestOf([declared]), stateDir, [write], second))
      .toThrow(/no hashed observation from this preparation/iu);
  });

  it('refuses a token hashed under a different confinement policy', async () => {
    const stateDir = await freshStateDir();
    const root = await makeTemp('sa-l1-policy-');
    const otherRoot = await makeTemp('sa-l1-policy-other-');
    const path = join(otherRoot, 'archive.tar.zst');
    await writeFile(path, 'an archive');
    const preparation = fixtureAuthority({ confinement: await confinementContext(root, []), ledger: captureLedgerBinding(stateDir) });
    // Hashed under the other root, where this preparation's forbidden set
    // does not apply: the token is genuine but not this confinement's.
    const hashed = await observeLocalFile(path, new Date().toISOString(), { root: otherRoot, preparation });
    const manifest = manifestOf([entry(KEYS[0]!)]);
    const declared = declaredFor(manifest.entries[0]!, path, hashed.observation);
    const write = writeFor(manifest, declared, hashed.observation, hashed.provenance);
    expect(() => issue(manifestOf([declared]), stateDir, [write], preparation))
      .toThrow(/different confinement policy/iu);
  });

  it('refuses persistence when the retained file changed after preparation', async () => {
    const stateDir = await freshStateDir();
    const root = await makeTemp('sa-l1-stale-file-');
    const path = join(root, 'archive.tar.zst');
    await writeFile(path, 'first-content');
    const preparation = fixtureAuthority({ confinement: await confinementContext(root, []), ledger: captureLedgerBinding(stateDir) });
    const hashed = await observeLocalFile(path, new Date().toISOString(), { root, preparation });
    const manifest = manifestOf([entry(KEYS[0]!)]);
    const declared = declaredFor(manifest.entries[0]!, path, hashed.observation);
    const write = writeFor(manifest, declared, hashed.observation, hashed.provenance);
    const batch = issue(manifestOf([declared]), stateDir, [write], preparation);
    await writeFile(path, 'changed-content-with-another-length');
    const ledger = openSessionArchiveLedger(stateDir);
    try {
      expect(() => ledger.applyArchives(batch, new Date().toISOString()))
        .toThrow(/changed after preparation/iu);
    } finally { ledger.close(); }
    expect(listExistingArchives(stateDir)).toEqual([]);
  });

  it.each(['appeared', 'symlinked ancestor'] as const)('refuses stale retained archive evidence after %s', async (change) => {
    const stateDir = await freshStateDir();
    const root = await makeTemp('sa-l1-stale-path-');
    const parent = join(root, 'retained');
    await mkdir(parent);
    const path = join(parent, 'archive.tar.zst');
    if (change === 'symlinked ancestor') await writeFile(path, 'unchanged archive content');
    const manifest = manifestOf([entry(KEYS[0]!, { local: { path } })]);
    const prepared = await captureRegistration({ manifest, stateDir, retainedRoot: root });
    if (change === 'appeared') {
      await writeFile(path, 'appeared after preparation');
    } else {
      const moved = `${parent}-moved`;
      renameSync(parent, moved);
      symlinkSync(moved, parent);
    }
    expect(() => applyCapturedRegistration({ prepared, stateDir })).toThrow(/retained archive changed after preparation/iu);
    expect(listExistingArchives(stateDir)).toEqual([]);
  });
});

describe('defensive copying (R5-1, N5)', () => {
  const preparation = (stateDir: string): FixtureAuthority => fixtureAuthority({
    confinement: { root: '', forbid: [] }, ledger: captureLedgerBinding(stateDir),
  });
  const genuine = async (): Promise<{ stateDir: string; manifest: LegacyAdoptionManifest; write: ArchiveWrite }> => {
    const stateDir = await freshStateDir();
    const manifest = manifestOf([entry(KEYS[0]!)]);
    const prepared = await captureRegistration({ manifest, stateDir });
    return { stateDir, manifest, write: prepared.batch.writes[0]! };
  };

  it('refuses accessor-backed data even when it carries a capability marker', async () => {
    const { stateDir, manifest, write } = await genuine();
    // A marker a caller can write is not a capability: only the private
    // minting registry is. Bypassing the copy would leave an accessor in the
    // "issued" batch, returning data issuance never saw (R5-1).
    const injected = 'the copy';
    const metadata = Object.defineProperty({ ...write.upsert.metadata }, 'missingFields', {
      enumerable: true, get: () => [injected],
    });
    Object.defineProperty(metadata, OBSERVATION_PROVENANCE, { value: 'hashed' });
    const marked = { ...write.upsert, metadata } as unknown as ArchiveUpsert;
    expect(() => fixtureBatch({ manifest, writes: [{ ...write, upsert: marked }], preparation: preparation(stateDir) }))
      .toThrow(/accessor/iu);
  });

  it('copies a forged capability marker instead of trusting it', async () => {
    const { stateDir, manifest, write } = await genuine();
    const metadata = { ...write.upsert.metadata } as Record<string, unknown>;
    Object.defineProperty(metadata, OBSERVATION_PROVENANCE, { value: 'hashed' });
    const batch = fixtureBatch({
      manifest, stateDir, preparation: preparation(stateDir),
      writes: [{ ...write, upsert: { ...write.upsert, metadata } as unknown as ArchiveUpsert }],
    });
    metadata.missingFields = ['injected'];
    // The issued batch is detached from the caller's object, marker or not.
    expect(batch.writes[0]!.upsert.metadata.missingFields).toEqual(write.upsert.metadata.missingFields);
    expect(batch.writes[0]!.upsert.metadata.missingFields).not.toEqual(['injected']);
  });

  it('copies into prototype-safe structures and keeps null prototypes', async () => {
    const { stateDir, manifest, write } = await genuine();
    const poisoned = JSON.parse('{"__proto__":{"polluted":true}}') as Record<string, unknown>;
    // A caller can hold its own data as a null-prototype dictionary (strict
    // parsing produces exactly that shape): the copy keeps it prototype-free.
    const dictionary = Object.assign(Object.create(null) as Record<string, unknown>, write.upsert.metadata, poisoned);
    const batch = fixtureBatch({
      manifest, stateDir, preparation: preparation(stateDir),
      writes: [{ ...write, upsert: { ...write.upsert, metadata: dictionary } as unknown as ArchiveUpsert }],
    });
    // An own `__proto__` key stays data: assigning it on `{}` replaces the
    // copy's prototype, which the caller would then control (N5, R5-1).
    expect(Object.getPrototypeOf(batch.writes[0]!.upsert.metadata)).toBeNull();
    expect(Object.prototype.hasOwnProperty.call(batch.writes[0]!.upsert.metadata, '__proto__')).toBe(true);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('rejects accessors, custom prototypes and extra properties in nested arrays', async () => {
    const { stateDir, manifest, write } = await genuine();
    const accessor = Object.defineProperty(['original'], '0', {
      get: () => { throw new Error('the accessor must not be invoked'); },
    });
    class CustomArray extends Array<string> {}
    for (const missingFields of [accessor, new CustomArray('original'), Object.assign(['original'], { extra: true })]) {
      const upsert = { ...write.upsert, metadata: { ...write.upsert.metadata, missingFields } };
      expect(() => issue(manifest, stateDir, [{ ...write, upsert }])).toThrow(/plain data/iu);
    }
  });
});

describe('adoption eligibility (N2)', () => {
  it('refuses a ledger write that would make an adoption-pending archive eligible', async () => {
    const stateDir = await freshStateDir();
    const manifest = manifestOf([entry(KEYS[0]!)]);
    await registerLegacyArchives({ manifest, stateDir });
    ledgerExec(stateDir, 'UPDATE holds SET deletion_eligible = 1');
    // Defence in depth: even a direct ledger write cannot persist the
    // contradictory pair status = ADOPTION_PENDING, deletion_eligible = 1.
    expect(() => concurrentWrite(stateDir, manifest, upsertOf(manifest, manifest.entries[0]!)))
      .toThrow(/ADOPTION_PENDING while it is deletion-eligible/iu);
    expect(ledgerProbe(stateDir)[0]?.deletion_eligible).toBe(1);
  });

  it('refuses re-registration of an archive in an incompatible lifecycle state', async () => {
    const stateDir = await freshStateDir();
    const manifest = manifestOf([entry(KEYS[0]!)]);
    await registerLegacyArchives({ manifest, stateDir });
    ledgerExec(stateDir, "UPDATE archives SET status = 'CLEANUP_FENCED'");
    await expect(registerLegacyArchives({ manifest, stateDir })).rejects.toThrow(/lifecycle state CLEANUP_FENCED/iu);
  });
});

describe('merged digest evidence (MAJOR 6, N3)', () => {
  const cipherEntry = (full: string | null, excerpt: string | null) => entry(KEYS[0]!, {
    remoteReceipt: {
      versionId: null, etag: null, ciphertextSizeBytes: 100,
      ciphertextSha256: full, ciphertextSha256Excerpt: excerpt,
      retentionMode: 'GOVERNANCE', retentionUntil: '2027-12-10',
    },
  });
  const consistentFull = `8e07733f${'c'.repeat(51)}aa35f`;

  it('refuses a contradicting full digest after an excerpt, and the inverse order', async () => {
    const excerptFirst = await freshStateDir();
    await registerLegacyArchives({ manifest: manifestOf([cipherEntry(null, '8e07733f…aa35f')]), stateDir: excerptFirst });
    await expect(registerLegacyArchives({ manifest: manifestOf([cipherEntry('a'.repeat(64), null)]), stateDir: excerptFirst }))
      .rejects.toThrow(/contradict|conflict/iu);

    const fullFirst = await freshStateDir();
    await registerLegacyArchives({ manifest: manifestOf([cipherEntry('a'.repeat(64), null)]), stateDir: fullFirst });
    await expect(registerLegacyArchives({ manifest: manifestOf([cipherEntry(null, '8e07733f…aa35f')]), stateDir: fullFirst }))
      .rejects.toThrow(/contradict|conflict/iu);
  });

  it('refuses a full digest that disagrees with only one end of the stored excerpt', async () => {
    // The suffix case is the one a prefix-only comparison would accept: the
    // first eight characters agree and only the trailing five differ (R3-4).
    const suffixDiffers = `8e07733f${'c'.repeat(51)}fffff`;
    const prefixDiffers = `00000000${'c'.repeat(51)}aa35f`;
    expect(consistentFull.startsWith('8e07733f') && consistentFull.endsWith('aa35f')).toBe(true);
    for (const full of [suffixDiffers, prefixDiffers]) {
      const excerptFirst = await freshStateDir();
      await registerLegacyArchives({ manifest: manifestOf([cipherEntry(null, '8e07733f…aa35f')]), stateDir: excerptFirst });
      await expect(registerLegacyArchives({ manifest: manifestOf([cipherEntry(full, null)]), stateDir: excerptFirst }))
        .rejects.toThrow(/excerpt contradicts the full digest/iu);
      const fullFirst = await freshStateDir();
      await registerLegacyArchives({ manifest: manifestOf([cipherEntry(full, null)]), stateDir: fullFirst });
      await expect(registerLegacyArchives({ manifest: manifestOf([cipherEntry(null, '8e07733f…aa35f')]), stateDir: fullFirst }))
        .rejects.toThrow(/excerpt contradicts the full digest/iu);
    }
  });

  it('refuses a plaintext full digest the stored excerpt contradicts, in both orders', async () => {
    const excerpt = 'b9edb622…f22f7';
    const agreeing = `b9edb622${'d'.repeat(51)}f22f7`;
    const contradicting = `b9edb622${'d'.repeat(51)}fffff`;
    const plaintextOnly = (full: string | null, stored: string | null) => manifestOf([entry(KEYS[0]!, {
      plaintext: { compressedSizeBytes: null, compressedSha256: full, compressedSha256Excerpt: stored },
    })]);
    // A full digest that agrees on both ends is merged, not refused.
    const merged = await freshStateDir();
    await registerLegacyArchives({ manifest: plaintextOnly(null, excerpt), stateDir: merged });
    await registerLegacyArchives({ manifest: plaintextOnly(agreeing, null), stateDir: merged });
    expect(storedEntry(merged, PREFIX + KEYS[0]!)?.plaintext.compressedSha256).toBe(agreeing);

    const excerptFirst = await freshStateDir();
    await registerLegacyArchives({ manifest: plaintextOnly(null, excerpt), stateDir: excerptFirst });
    await expect(registerLegacyArchives({ manifest: plaintextOnly(contradicting, null), stateDir: excerptFirst }))
      .rejects.toThrow(/plaintext\.compressedSha256 excerpt contradicts the full digest/iu);
    // The refusal is a refusal: the registered entry keeps its excerpt and no
    // full digest is written on the way out.
    expect(storedEntry(excerptFirst, PREFIX + KEYS[0]!)?.plaintext.compressedSha256).toBeNull();

    const fullFirst = await freshStateDir();
    await registerLegacyArchives({ manifest: plaintextOnly(contradicting, null), stateDir: fullFirst });
    await expect(registerLegacyArchives({ manifest: plaintextOnly(null, excerpt), stateDir: fullFirst }))
      .rejects.toThrow(/plaintext\.compressedSha256 excerpt contradicts the full digest/iu);
  });

  it('accepts a full digest that agrees with the stored excerpt', async () => {
    const stateDir = await freshStateDir();
    await registerLegacyArchives({ manifest: manifestOf([cipherEntry(null, '8e07733f…aa35f')]), stateDir });
    const merged = await registerLegacyArchives({ manifest: manifestOf([cipherEntry(consistentFull, null)]), stateDir });
    expect(merged.archives).toHaveLength(1);
    expect(merged.archives[0]?.evidenceLevels).toEqual(['OPERATOR_REPORTED']);
  });

  it('refuses a changed plaintext excerpt instead of overwriting it', async () => {
    const stateDir = await freshStateDir();
    const withExcerpt = (excerpt: string) => manifestOf([entry(KEYS[0]!, {
      plaintext: { compressedSizeBytes: null, compressedSha256: null, compressedSha256Excerpt: excerpt },
    })]);
    await registerLegacyArchives({ manifest: withExcerpt('b9edb622…f22f7'), stateDir });
    await expect(registerLegacyArchives({ manifest: withExcerpt('c796d263…281f'), stateDir }))
      .rejects.toThrow(/compressedSha256Excerpt/iu);
  });
});

describe('identity transitions (MAJOR 7)', () => {
  it('refuses a second live identity for one object key', async () => {
    const stateDir = await freshStateDir();
    await registerLegacyArchives({ manifest: manifestOf([entry(KEYS[2]!)]), stateDir });
    const finalManifest = manifestOf([entry(KEYS[2]!, { remoteReceipt: { ...RECEIPT_V2 } })]);
    // A concurrent writer that writes the final identity without retiring the
    // provisional one would leave two active rows for one object key: the
    // ledger refuses it instead of leaving the active identity ambiguous, and
    // the destination never inherits records it did not create (R3-1).
    expect(() => concurrentWrite(stateDir, finalManifest, upsertOf(finalManifest, finalManifest.entries[0]!)))
      .toThrow(/active provisional identity/iu);
    const rows = ledgerProbe(stateDir);
    expect(rows).toHaveLength(1);
    expect(rows.map((row) => [row.status, row.kind])).toEqual([['ADOPTION_PENDING', 'ADOPTION_HOLD']]);
  });

  it('preserves the accumulated evidence of the active identity whatever the id order', async () => {
    const namespace = manifestOf([entry(KEYS[2]!)]).namespace.namespaceId;
    const objectKey = PREFIX + KEYS[2]!;
    const full = `8e07733f${'c'.repeat(51)}aa35f`;
    const excerpt = '8e07733f…aa35f';
    const provisionalId = legacyArchiveId({ namespaceId: namespace, objectKey, versionId: null });
    // Deterministic search: one version whose final identity sorts before the
    // provisional one and one that sorts after it, so the merge cannot depend
    // on the archive-id order (R3-1).
    const versionSorting = (wanted: 'before' | 'after'): string => {
      for (let index = 0; index < 200; index += 1) {
        const candidate = `v-${index}`;
        const id = legacyArchiveId({ namespaceId: namespace, objectKey, versionId: candidate });
        if (wanted === 'before' ? id < provisionalId : id > provisionalId) return candidate;
      }
      throw new Error(`no version id sorts ${wanted} the provisional identity`);
    };
    for (const wanted of ['before', 'after'] as const) {
      const versionId = versionSorting(wanted);
      const receipt = (override: Record<string, unknown>) => manifestOf([entry(KEYS[2]!, {
        remoteReceipt: {
          versionId: null, etag: null, ciphertextSizeBytes: 100,
          ciphertextSha256: null, ciphertextSha256Excerpt: null,
          retentionMode: 'GOVERNANCE', retentionUntil: '2027-12-10', ...override,
        },
      })]);
      const scoped = await freshStateDir();
      await registerLegacyArchives({ manifest: receipt({}), stateDir: scoped });
      await registerLegacyArchives({ manifest: receipt({ versionId, ciphertextSha256: full }), stateDir: scoped });
      // An incomplete manifest that carries only the excerpt must merge into
      // what the active identity accumulated, not into the retired row.
      await registerLegacyArchives({ manifest: receipt({ versionId, ciphertextSha256Excerpt: excerpt }), stateDir: scoped });
      const stored = storedEntry(scoped, objectKey);
      expect(stored?.remoteReceipt.ciphertextSha256, wanted).toBe(full);
      expect(stored?.remoteReceipt.ciphertextSha256Excerpt, wanted).toBe(excerpt);
      expect(stored?.completeness, wanted).toBe('UNKNOWN');
      expect(ledgerProbe(scoped).filter((row) => row.status === 'ADOPTION_PENDING'), wanted).toHaveLength(1);
    }
  });

  it('refuses a registration without a version id once the identity is finalised', async () => {
    const stateDir = await freshStateDir();
    await registerLegacyArchives({ manifest: manifestOf([entry(KEYS[2]!)]), stateDir });
    await registerLegacyArchives({ stateDir, manifest: manifestOf([entry(KEYS[2]!, { remoteReceipt: { ...RECEIPT_V2 } })]) });
    // The final identity is assigned once: an incomplete re-registration may
    // not recreate the retired provisional identity (design section 4.3).
    await expect(registerLegacyArchives({ manifest: manifestOf([entry(KEYS[2]!)]), stateDir }))
      .rejects.toThrow(/already finalised/iu);
    expect(ledgerProbe(stateDir).map((row) => row.status)).toEqual(['ADOPTION_PENDING', 'SUPERSEDED']);
  });

  it('never reactivates a superseded identity', async () => {
    const stateDir = await freshStateDir();
    const provisional = await registerLegacyArchives({ manifest: manifestOf([entry(KEYS[2]!)]), stateDir });
    await registerLegacyArchives({ stateDir, manifest: manifestOf([entry(KEYS[2]!, { remoteReceipt: { ...RECEIPT_V2 } })]) });
    const retired = listExistingArchives(stateDir).find((row) => row.status === 'SUPERSEDED')!;
    expect(retired.archiveId).toBe(provisional.archives[0]!.archiveId);
    const manifest = manifestOf([entry(KEYS[2]!)]);
    const upsert = upsertOf(manifest, retired.metadata.entry);
    const ledger = openSessionArchiveLedger(stateDir);
    try {
      const observed = archiveRowSnapshot(ledger.findArchives(upsert.namespaceId, upsert.objectKey));
      expect(() => ledger.applyArchives(issue(manifest, stateDir, [{ upsert, observed, observation: absentLocalEvidence() }]), new Date().toISOString()))
        .toThrow(/superseded/iu);
    } finally { ledger.close(); }
    expect(ledgerProbe(stateDir).map((row) => row.status)).toEqual(['ADOPTION_PENDING', 'SUPERSEDED']);
  });

  it('re-registers a finalised archive without refusing its own transition', async () => {
    const stateDir = await freshStateDir();
    const finalManifest = manifestOf([entry(KEYS[2]!, { remoteReceipt: { ...RECEIPT_V2 } })]);
    await registerLegacyArchives({ manifest: manifestOf([entry(KEYS[2]!)]), stateDir });
    const finalized = await registerLegacyArchives({ manifest: finalManifest, stateDir });
    // A repeated registration of the same manifest must preserve the identity
    // it already established, not refuse the transition it applied itself
    // (RED 1.4).
    const again = await registerLegacyArchives({ manifest: finalManifest, stateDir });
    expect(again.archives[0]?.archiveId).toBe(finalized.archives[0]?.archiveId);
    expect(ledgerProbe(stateDir).map((row) => [row.status, row.kind, row.deletion_eligible])).toEqual([
      ['ADOPTION_PENDING', 'ADOPTION_HOLD', 0],
      ['SUPERSEDED', 'ADOPTION_HOLD', 0],
    ]);
  });

  it('refuses to retire a provisional identity cleanup has fenced', async () => {
    const stateDir = await freshStateDir();
    const provisionalManifest = manifestOf([entry(KEYS[2]!)]);
    await registerLegacyArchives({ manifest: provisionalManifest, stateDir });
    // The provisional archive is fenced and its hold allows no deletion, so
    // only its lifecycle state stands between it and a normal finalisation.
    ledgerExec(stateDir, "UPDATE archives SET status = 'CLEANUP_FENCED'");
    ledgerExec(stateDir, "UPDATE holds SET kind = 'CLEANUP_HOLD', deletion_eligible = 0");
    const before = ledgerProbe(stateDir);
    const finalManifest = manifestOf([entry(KEYS[2]!, { remoteReceipt: { ...RECEIPT_V2 } })]);
    const upsert = upsertOf(finalManifest, finalManifest.entries[0]!);
    const previousArchiveId = legacyArchiveId({
      namespaceId: provisionalManifest.namespace.namespaceId, objectKey: PREFIX + KEYS[2]!, versionId: null,
    });
    const ledger = openSessionArchiveLedger(stateDir);
    try {
      const observed = archiveRowSnapshot(ledger.findArchives(upsert.namespaceId, upsert.objectKey));
      const write = { upsert: { ...upsert, previousArchiveId }, observed, observation: absentLocalEvidence() };
      expect(() => ledger.applyArchives(issue(finalManifest, stateDir, [write]), new Date().toISOString()))
        .toThrow(/only an adoption-pending provisional can be retired/iu);
    } finally { ledger.close(); }
    // Neither identity nor hold changes: a fence is not a detour (R4-1).
    expect(ledgerProbe(stateDir)).toEqual(before);
  });

  it('refuses a new finalised identity beside one already registered', async () => {
    const stateDir = await freshStateDir();
    await registerLegacyArchives({ manifest: manifestOf([entry(KEYS[2]!)]), stateDir });
    await registerLegacyArchives({ stateDir, manifest: manifestOf([entry(KEYS[2]!, { remoteReceipt: { ...RECEIPT_V2 } })]) });
    // A second final version retiring nothing: the pre-write state holds one
    // active identity, so only the state the write would produce refuses it.
    const competing = manifestOf([entry(KEYS[2]!, { remoteReceipt: { ...RECEIPT_V2, versionId: 'v-3' } })]);
    const upsert = upsertOf(competing, competing.entries[0]!);
    const ledger = openSessionArchiveLedger(stateDir);
    try {
      const observed = archiveRowSnapshot(ledger.findArchives(upsert.namespaceId, upsert.objectKey));
      expect(() => ledger.applyArchives(issue(competing, stateDir, [{ upsert, observed, observation: absentLocalEvidence() }]), new Date().toISOString()))
        .toThrow(/active identities/iu);
    } finally { ledger.close(); }
    expect(ledgerProbe(stateDir).map((row) => row.status)).toEqual(['ADOPTION_PENDING', 'SUPERSEDED']);
  });

  it('refuses a finalisation that would drop the provisional receipt evidence', async () => {
    const stateDir = await freshStateDir();
    const receipt = {
      versionId: null, etag: null, ciphertextSizeBytes: 100, ciphertextSha256: null,
      ciphertextSha256Excerpt: null, retentionMode: 'GOVERNANCE', retentionUntil: '2027-12-10',
    };
    const provisionalManifest = manifestOf([entry(KEYS[2]!, { remoteReceipt: { ...receipt, etag: '"abc"' } })]);
    await registerLegacyArchives({ manifest: provisionalManifest, stateDir });
    // The finalisation names the final version and drops the etag the
    // provisional registration already established: evidence accumulated by
    // the retired identity may not disappear with it (R4-2).
    const finalManifest = manifestOf([entry(KEYS[2]!, { remoteReceipt: { ...receipt, versionId: 'v-2' } })]);
    const upsert = upsertOf(finalManifest, finalManifest.entries[0]!);
    const previousArchiveId = legacyArchiveId({
      namespaceId: provisionalManifest.namespace.namespaceId, objectKey: PREFIX + KEYS[2]!, versionId: null,
    });
    const ledger = openSessionArchiveLedger(stateDir);
    try {
      const observed = archiveRowSnapshot(ledger.findArchives(upsert.namespaceId, upsert.objectKey));
      const write = { upsert: { ...upsert, previousArchiveId }, observed, observation: absentLocalEvidence() };
      expect(() => ledger.applyArchives(issue(finalManifest, stateDir, [write]), new Date().toISOString()))
        .toThrow(/would be dropped from the registered receipt/iu);
    } finally { ledger.close(); }
    expect(storedEntry(stateDir, PREFIX + KEYS[2]!)?.remoteReceipt.etag).toBe('"abc"');
  });
});

describe('ledger durability and schema (MINOR 17, N7)', () => {
  it('binds metadata to an unambiguous identity', () => {
    const key = Buffer.alloc(32, 7);
    const metadata = {
      entry: parseLegacyAdoptionManifest(runbookManifestText()).entries[0]!,
      manifestDigest: 'probe', localObserved: null as StoredLocalObservation | null,
      discrepancies: [], missingFields: [], registeredAt: new Date().toISOString(),
    };
    // Two triples a delimiter-joined AAD would collapse into the same bytes.
    const blob = encryptBlob(key, { archiveId: 'a|b', namespaceId: 'c', objectKey: 'd' }, metadata);
    expect(() => decryptBlob(key, { archiveId: 'a', namespaceId: 'b|c', objectKey: 'd' }, blob)).toThrow();
  });

  it('reports a post-commit failure as committed instead of rolling back', async () => {
    const stateDir = await freshStateDir();
    const manifest = manifestOf([entry(KEYS[0]!)]);
    const prepared = await captureRegistration({ manifest, stateDir });
    const ledger = openSessionArchiveLedger(stateDir, { afterCommit: () => { throw new Error('permission repair failed'); } });
    try {
      expect(() => ledger.applyArchives(prepared.batch, new Date().toISOString())).toThrow(/committed/iu);
    } finally {
      ledger.close();
    }
    // The rows are durable: the failure is reported as committed state, and no
    // rollback was attempted after the commit (N7).
    expect(ledgerProbe(stateDir).map((row) => row.object_key)).toEqual([manifest.entries[0]!.objectKey]);
  });

  it('repairs a world-readable ledger key file', async () => {
    const stateDir = await freshStateDir();
    await registerLegacyArchives({ manifest: manifestOf([entry(KEYS[0]!)]), stateDir });
    const keyPath = join(stateDir, 'ledger.key');
    chmodSync(keyPath, 0o644);
    await registerLegacyArchives({ manifest: manifestOf([entry(KEYS[1]!)]), stateDir });
    expect(statSync(keyPath).mode & 0o777).toBe(0o600);
  });
});

describe('gate policy (BLOCKER 3)', () => {
  it('raises no timeout override in this suite or its vitest config', () => {
    const root = fileURLToPath(new URL('.', import.meta.url));
    const override = new RegExp([
      ['test', 'Timeout'].join(''),
      ['hook', 'Timeout'].join(''),
      ['timeout', ':'].join(''),
    ].join('|'), 'u');
    const sources = readdirSync(root).filter((file) => file.endsWith('.ts')).map((file) => readFileSync(join(root, file), 'utf8'));
    sources.push(readFileSync(new URL('../../vitest.config.ts', import.meta.url), 'utf8'));
    expect(sources.filter((source) => override.test(source))).toEqual([]);
  });
});

describe('public entry points validate the manifest (N6, MAJOR 10)', () => {
  // A typed manifest is not validated by the type system: these are the values
  // a caller can hand the exported functions.
  const typed = (entries: unknown[]): LegacyAdoptionManifest => ({
    schema: 'legacy-adoption-v1',
    namespace: { namespaceId: 'ns-typed', bucket: 'sentropic-session-archive', prefix: PREFIX },
    entries,
  } as unknown as LegacyAdoptionManifest);

  it('refuses remote-verified evidence handed straight to the registration API', async () => {
    const stateDir = await freshStateDir();
    const manifest = typed([entry(KEYS[0]!, {
      provenance: { receiptRefs: ['operator'], evidenceLevels: ['OPERATOR_REPORTED', 'REMOTE_VERIFIED'] },
    })]);
    await expect(registerLegacyArchives({ manifest, stateDir })).rejects.toThrow(/REMOTE_VERIFIED/iu);
    await expect(planLegacyRegistration({ manifest })).rejects.toThrow(/REMOTE_VERIFIED/iu);
    // Refused before any ledger state exists.
    expect(existsSync(join(stateDir, SESSION_ARCHIVE_LEDGER_FILE))).toBe(false);
  });

  it('refuses declared PROVEN completeness and duplicated identities', async () => {
    await expect(planLegacyRegistration({ manifest: typed([entry(KEYS[0]!, { completeness: 'PROVEN' })]) }))
      .rejects.toThrow(/PROVEN/iu);
    await expect(planLegacyRegistration({ manifest: typed([entry(KEYS[0]!), entry(KEYS[0]!)]) }))
      .rejects.toThrow(/duplicate objectKey/iu);
  });

  it('refuses an unknown field added to a typed manifest', async () => {
    await expect(planLegacyRegistration({ manifest: typed([entry(KEYS[0]!, { surprise: 1 })]) }))
      .rejects.toThrow(/unknown field/iu);
  });

  it('re-validates a write handed straight to the commit entry point', async () => {
    const stateDir = await freshStateDir();
    const manifest = manifestOf([entry(KEYS[0]!)]);
    const smuggled: LegacyAdoptionEntry = {
      ...manifest.entries[0]!,
      completeness: 'PROVEN',
      provenance: { receiptRefs: ['operator'], evidenceLevels: ['OPERATOR_REPORTED', 'REMOTE_VERIFIED'] },
    };
    const write: ArchiveWrite = {
      upsert: { ...upsertOf(manifest, smuggled), completeness: 'PROVEN' },
      observed: [], observation: absentLocalEvidence(),
    };
    // A structurally built batch is refused before the ledger opens: it carries
    // every field a prepared batch has, so only issuance itself can be missing.
    expect(() => applyCapturedRegistration({ stateDir, prepared: { batch: { stateDir, manifest, writes: [write] } } }))
      .toThrow(/issued by preparation/iu);
    // ... and even an issued write cannot persist phase-B evidence (N6, R3-2).
    expect(() => applyCapturedRegistration({ stateDir, prepared: { batch: issue(manifest, stateDir, [write]) } }))
      .toThrow(/REMOTE_VERIFIED/iu);
    // Refused before anything is persisted.
    expect(listExistingArchives(stateDir)).toEqual([]);
  });
});

describe('truncated operator digest (N4)', () => {
  it('compares the observed hash with the excerpt on both ends and never promotes it', async () => {
    const root = await makeTemp('sa-l1-excerpt-');
    const contradictingPath = join(root, 'archive-c.tar.zst');
    const matchingPath = join(root, 'archive-d.tar.zst');
    const payload = 'synthetic-zstd-bytes-for-excerpt-checks';
    await writeFile(contradictingPath, payload);
    await writeFile(matchingPath, payload);
    const observed = await shaOf(matchingPath);
    const size = statSync(matchingPath).size;
    const tail = observed.slice(-5);
    const contradictingExcerpt = `deadbeef…${tail}`;
    const matchingExcerpt = `${observed.slice(0, 8)}…${tail}`;
    const stateDir = await freshStateDir();
    const report = await registerLegacyArchives({
      retainedRoot: root,
      stateDir,
      manifest: manifestOf([
        entry(KEYS[0]!, {
          local: { path: contradictingPath },
          plaintext: { compressedSizeBytes: size, compressedSha256: null, compressedSha256Excerpt: contradictingExcerpt },
        }),
        entry(KEYS[1]!, {
          local: { path: matchingPath },
          plaintext: { compressedSizeBytes: size, compressedSha256: null, compressedSha256Excerpt: matchingExcerpt },
        }),
      ]),
    });
    const [bad, good] = report.archives;
    expect(bad?.discrepancies).toEqual([
      { field: 'compressedSha256Excerpt', operatorReported: contradictingExcerpt, localObserved: observed },
    ]);
    expect(good?.discrepancies).toEqual([]);
    expect(bad?.status).toBe('ADOPTION_PENDING');
    // The excerpt stays an excerpt: the stored entry keeps a null full digest,
    // and no verified evidence is derived from it (N4).
    const key = storedKey(stateDir);
    const db = new DatabaseSync(join(stateDir, SESSION_ARCHIVE_LEDGER_FILE), { readOnly: true });
    try {
      const rows = db.prepare('SELECT archive_id, namespace_id, object_key, metadata_blob FROM archives ORDER BY object_key')
        .all() as unknown as Array<{ archive_id: string; namespace_id: string; object_key: string; metadata_blob: string }>;
      const stored = new Map(rows.map((row) => [row.object_key, decryptBlob(key, {
        archiveId: row.archive_id, namespaceId: row.namespace_id, objectKey: row.object_key,
      }, row.metadata_blob).entry] as const));
      expect([...stored.values()].map((item) => item.plaintext.compressedSha256)).toEqual([null, null]);
      expect(stored.get(PREFIX + KEYS[0]!)?.plaintext.compressedSha256Excerpt).toBe(contradictingExcerpt);
      expect(stored.get(PREFIX + KEYS[1]!)?.plaintext.compressedSha256Excerpt).toBe(matchingExcerpt);
    } finally {
      db.close();
    }
  });
});
