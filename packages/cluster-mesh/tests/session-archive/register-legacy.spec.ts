// Lot 1 RED 1.1, 1.2, 1.4 and the ledger half of 1.5 (DESIGN-r4-clean §13).
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runSessionArchiveCli } from '../../src/session-archive/cli.js';
import { decryptBlob, encryptBlob, loadOrCreateKey } from '../../src/session-archive/ledger-crypto.js';
import { legacyArchiveId, listExistingArchives, openSessionArchiveLedger, SESSION_ARCHIVE_LEDGER_FILE } from '../../src/session-archive/ledger.js';
import type { ArchiveUpsert, StoredLocalObservation } from '../../src/session-archive/ledger.js';
import { parseLegacyAdoptionManifest, type LegacyAdoptionEntry, type LegacyAdoptionManifest } from '../../src/session-archive/manifest.js';
import { installSessionArchiveRemoteClientFactory } from '../../src/session-archive/remote-boundary.js';
import { commitPreparedRegistration, planLegacyRegistration, prepareLegacyRegistration, registerLegacyArchives } from '../../src/session-archive/register.js';
import { installNetworkDeny, networkSpecifiersIn, sessionArchiveGraph, sessionArchiveSources } from './offline-guard.js';
import { RUNBOOK_PREFIX, RUNBOOK_UPLOADS, runbookManifest, runbookManifestText } from './runbook-fixture.js';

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
const ledgerExec = (stateDir: string, sql: string, ...params: Array<string | number | null>): void => {
  const db = new DatabaseSync(join(stateDir, SESSION_ARCHIVE_LEDGER_FILE));
  try { db.prepare(sql).run(...params); } finally { db.close(); }
};
/** An upsert for the ledger API, as a second writer would build it. */
const upsertOf = (manifest: LegacyAdoptionManifest, entryOverride: LegacyAdoptionEntry, status = 'ADOPTION_PENDING'): ArchiveUpsert => ({
  archiveId: legacyArchiveId({
    namespaceId: manifest.namespace.namespaceId,
    objectKey: entryOverride.objectKey,
    versionId: entryOverride.remoteReceipt.versionId,
  }),
  namespaceId: manifest.namespace.namespaceId, bucket: manifest.namespace.bucket, prefix: manifest.namespace.prefix,
  objectKey: entryOverride.objectKey, versionId: entryOverride.remoteReceipt.versionId, status,
  completeness: 'UNKNOWN', kid: entryOverride.crypto.kid, ciphertextSizeBytes: entryOverride.remoteReceipt.ciphertextSizeBytes,
  metadata: {
    entry: entryOverride, manifestDigest: 'concurrent-writer', localObserved: null,
    discrepancies: [], missingFields: [], registeredAt: new Date().toISOString(),
  },
});
/** Write through the ledger as a concurrent process would, then close. */
const concurrentWrite = (stateDir: string, upsert: ArchiveUpsert, observedArchiveIds: readonly string[]): void => {
  const ledger = openSessionArchiveLedger(stateDir);
  try { ledger.applyArchives([{ upsert, observedArchiveIds, validate: () => undefined }], new Date().toISOString()); } finally { ledger.close(); }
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
  for (const key of Object.keys(process.env)) if (key.startsWith('SESSION_ARCHIVE_S3_')) delete process.env[key];
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe('registration (RED 1.1)', () => {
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
      const now = new Date().toISOString();
      const manifestEntry = manifest.entries[0]!;
      const archiveId = legacyArchiveId({ namespaceId: manifest.namespace.namespaceId, objectKey: manifestEntry.objectKey, versionId: null });
      ledger.applyArchives([{ upsert: upsertOf(manifest, manifestEntry), observedArchiveIds: [archiveId], validate: () => undefined }], now);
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

  it('stamps the schema version and refuses an unknown one', async () => {
    const stateDir = await freshStateDir();
    await registerLegacyArchives({ manifest: manifestOf([entry(KEYS[0]!)]), stateDir });
    const db = new DatabaseSync(join(stateDir, SESSION_ARCHIVE_LEDGER_FILE));
    try {
      expect((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(2);
      db.exec('PRAGMA user_version = 99');
    } finally { db.close(); }
    await expect(registerLegacyArchives({ manifest: manifestOf([entry(KEYS[1]!)]), stateDir })).rejects.toThrow(/schema version/u);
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
    const provisional = await prepareLegacyRegistration({ manifest: manifestOf([entry(KEYS[2]!)]), stateDir });
    // Prepared before the first registration committed: its snapshot is empty.
    const finalising = await prepareLegacyRegistration({
      stateDir,
      manifest: manifestOf([entry(KEYS[2]!, { remoteReceipt: { ...RECEIPT_V2 } })]),
    });
    commitPreparedRegistration({ stateDir, prepared: provisional });
    expect(() => commitPreparedRegistration({ stateDir, prepared: finalising })).toThrow(/stale snapshot/iu);
    // The first writer's receipt is intact; nothing was overwritten.
    const rows = ledgerProbe(stateDir);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe('ADOPTION_PENDING');
  });

  it('refuses a second provisional finalisation that observed the same snapshot', async () => {
    const stateDir = await freshStateDir();
    await registerLegacyArchives({ manifest: manifestOf([entry(KEYS[2]!)]), stateDir });
    const first = await prepareLegacyRegistration({ stateDir, manifest: manifestOf([entry(KEYS[2]!, { remoteReceipt: { ...RECEIPT_V2 } })]) });
    const second = await prepareLegacyRegistration({ stateDir, manifest: manifestOf([entry(KEYS[2]!, { remoteReceipt: { ...RECEIPT_V2 } })]) });
    commitPreparedRegistration({ stateDir, prepared: first });
    // The second write would create a second live identity for one object key.
    expect(() => commitPreparedRegistration({ stateDir, prepared: second })).toThrow(/stale snapshot/iu);
    expect(ledgerProbe(stateDir).filter((row) => row.status === 'ADOPTION_PENDING')).toHaveLength(1);
  });

  it('re-reads the receipt inside the write transaction and refuses a replaced value', async () => {
    const stateDir = await freshStateDir();
    const receipt = {
      versionId: 'v-1', etag: '"abc"', ciphertextSizeBytes: 100,
      ciphertextSha256: 'a'.repeat(64), ciphertextSha256Excerpt: null,
      retentionMode: 'GOVERNANCE', retentionUntil: '2027-12-10',
    };
    const manifest = manifestOf([entry(KEYS[0]!, { remoteReceipt: receipt })]);
    await registerLegacyArchives({ manifest, stateDir });
    const prepared = await prepareLegacyRegistration({ manifest, stateDir });
    // A concurrent writer updates the receipt of the same identity: the ids
    // still match, so only the in-transaction receipt check can refuse (N1).
    const replaced: LegacyAdoptionEntry = {
      ...manifest.entries[0]!,
      remoteReceipt: { ...manifest.entries[0]!.remoteReceipt, etag: '"def"' },
    };
    const archiveId = legacyArchiveId({ namespaceId: manifest.namespace.namespaceId, objectKey: replaced.objectKey, versionId: 'v-1' });
    concurrentWrite(stateDir, upsertOf(manifest, replaced), [archiveId]);
    expect(() => commitPreparedRegistration({ stateDir, prepared })).toThrow(/etag differs from the registered receipt/iu);
  });
});

describe('adoption eligibility (N2)', () => {
  it('refuses a ledger write that would make an adoption-pending archive eligible', async () => {
    const stateDir = await freshStateDir();
    const manifest = manifestOf([entry(KEYS[0]!)]);
    const registered = await registerLegacyArchives({ manifest, stateDir });
    ledgerExec(stateDir, 'UPDATE holds SET deletion_eligible = 1');
    const archiveId = registered.archives[0]!.archiveId;
    // Defence in depth: even a direct ledger write cannot persist the
    // contradictory pair status = ADOPTION_PENDING, deletion_eligible = 1.
    expect(() => concurrentWrite(stateDir, upsertOf(manifest, manifest.entries[0]!), [archiveId]))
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
  it('refuses a transition into an identity that already owns a hold or receipt', async () => {
    const stateDir = await freshStateDir();
    const provisional = await registerLegacyArchives({ manifest: manifestOf([entry(KEYS[2]!)]), stateDir });
    const finalManifest = manifestOf([entry(KEYS[2]!, { remoteReceipt: { ...RECEIPT_V2 } })]);
    // Another process registers the final identity first: it owns its own hold
    // and receipt.
    concurrentWrite(stateDir, upsertOf(finalManifest, finalManifest.entries[0]!), [provisional.archives[0]!.archiveId]);
    // Migrating the earlier evidence would skip the destination's records and
    // then delete the earlier row, so the transition is refused instead.
    await expect(registerLegacyArchives({ manifest: finalManifest, stateDir })).rejects.toThrow(/already owns a hold or receipt/iu);
    const rows = ledgerProbe(stateDir);
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.status)).toEqual(['ADOPTION_PENDING', 'ADOPTION_PENDING']);
    expect(rows.map((row) => row.kind)).toEqual(['ADOPTION_HOLD', 'ADOPTION_HOLD']);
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

  it('refuses an unversioned database that already carries tables', async () => {
    const stateDir = await freshStateDir();
    const db = new DatabaseSync(join(stateDir, SESSION_ARCHIVE_LEDGER_FILE));
    try { db.exec('CREATE TABLE legacy_marker (id TEXT PRIMARY KEY)'); } finally { db.close(); }
    expect(() => openSessionArchiveLedger(stateDir)).toThrow(/unversioned/iu);
  });

  it('reports a post-commit failure as committed instead of rolling back', async () => {
    const stateDir = await freshStateDir();
    const manifest = manifestOf([entry(KEYS[0]!)]);
    const prepared = await prepareLegacyRegistration({ manifest, stateDir });
    const ledger = openSessionArchiveLedger(stateDir, { afterCommit: () => { throw new Error('permission repair failed'); } });
    try {
      expect(() => ledger.applyArchives(prepared.writes, new Date().toISOString())).toThrow(/committed/iu);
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
    // The commit entry point accepts prepared writes, so a caller can skip the
    // manifest parser and declare phase-B evidence directly (N6).
    const smuggled: LegacyAdoptionEntry = {
      ...manifest.entries[0]!,
      completeness: 'PROVEN',
      provenance: { receiptRefs: ['operator'], evidenceLevels: ['OPERATOR_REPORTED', 'REMOTE_VERIFIED'] },
    };
    expect(() => commitPreparedRegistration({
      stateDir,
      prepared: {
        writes: [{
          upsert: { ...upsertOf(manifest, smuggled), completeness: 'PROVEN' },
          observedArchiveIds: [], validate: () => undefined,
        }],
      },
    })).toThrow(/REMOTE_VERIFIED/iu);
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
    const key = loadOrCreateKey(stateDir, false);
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
