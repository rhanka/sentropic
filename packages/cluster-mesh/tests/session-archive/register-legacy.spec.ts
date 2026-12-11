// Lot 1 RED 1.1, 1.2, 1.4 and the ledger half of 1.5 (DESIGN-r4-clean §13).
import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runSessionArchiveCli } from '../../src/session-archive/cli.js';
import { openSessionArchiveLedger, SESSION_ARCHIVE_LEDGER_FILE } from '../../src/session-archive/ledger.js';
import { parseLegacyAdoptionManifest } from '../../src/session-archive/manifest.js';
import { installSessionArchiveRemoteClientFactory } from '../../src/session-archive/remote-boundary.js';
import { planLegacyRegistration, registerLegacyArchives } from '../../src/session-archive/register.js';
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
const manifestOf = (entries: unknown[], namespace: Record<string, unknown> = {}) => parseLegacyAdoptionManifest(JSON.stringify({
  schema: 'legacy-adoption-v1',
  namespace: { namespaceId: 'ns-real-1', bucket: 'sentropic-session-archive', prefix: PREFIX, ...namespace },
  entries,
}));

const tempDirs: string[] = [];
const makeTemp = async (prefix: string): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), prefix));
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
      FROM archives a LEFT JOIN holds h ON h.archive_id = a.archive_id ORDER BY a.object_key`).all() as unknown as LedgerProbeRow[];
  } finally { db.close(); }
};
const ledgerExec = (stateDir: string, sql: string, ...params: Array<string | number | null>): void => {
  const db = new DatabaseSync(join(stateDir, SESSION_ARCHIVE_LEDGER_FILE));
  try { db.prepare(sql).run(...params); } finally { db.close(); }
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
    const srcDir = fileURLToPath(new URL('../../src/session-archive/', import.meta.url));
    const source = readdirSync(srcDir).filter((f) => f.endsWith('.ts')).map((f) => readFileSync(join(srcDir, f), 'utf8')).join('\n');
    expect(source).not.toMatch(/@aws-sdk|from\s+['"]node:https?['"]|\bfetch\s*\(/);
  });
});

describe('registration (RED 1.2)', () => {
  it('detects mismatching operator receipts against independently computed local hashes', async () => {
    const work = await mkdtemp(join(tmpdir(), 'sa-l1-local-'));
    const localPath = join(work, 'archive.tar.zst');
    await writeFile(localPath, 'synthetic-zstd-bytes-for-lot-1');
    await utimes(localPath, new Date(), new Date());
    const realSha = await shaOf(localPath);
    const realSize = (await stat(localPath)).size;
    const mismatched = entry(KEYS[0]!, {
      local: { path: localPath },
      plaintext: { compressedSizeBytes: realSize + 7, compressedSha256: 'b'.repeat(64), compressedSha256Excerpt: null },
    });
    const matching = entry(KEYS[1]!, {
      local: { path: localPath },
      plaintext: { compressedSizeBytes: realSize, compressedSha256: realSha, compressedSha256Excerpt: null },
    });
    const report = await registerLegacyArchives({ manifest: manifestOf([mismatched, matching]), stateDir: await stateDir() });
    const [bad, good] = report.archives;
    expect(bad?.localObserved?.sha256).toBe(realSha);
    expect(bad?.localObserved?.sizeBytes).toBe(realSize);
    expect(bad?.discrepancies.map((d) => d.field)).toEqual(expect.arrayContaining(['compressedSha256', 'compressedSizeBytes']));
    expect(good?.discrepancies).toEqual([]);
    expect(bad?.status).toBe('ADOPTION_PENDING');
    expect(bad?.status).not.toMatch(/VERIFIED/);
  });
});

describe('registration (RED 1.4 + 1.5)', () => {
  it('preserves identity, evidence and holds across repeats and restart', async () => {
    const dir = await stateDir();
    const manifest = manifestOf([entry(KEYS[2]!)]);
    const first = await registerLegacyArchives({ manifest, stateDir: dir });
    const second = await registerLegacyArchives({ manifest, stateDir: dir });
    expect(second.archives[0]?.archiveId).toBe(first.archives[0]?.archiveId);
    expect(second.archives).toHaveLength(1);
    const out: string[] = [];
    const code = await runSessionArchiveCli(['session-archive', 'status', '--state-dir', dir, '--json'], { stdout: (s) => out.push(s) });
    expect(code).toBe(0);
    const status = JSON.parse(out.join('')) as { archives: Array<{ archiveId: string; status: string; deletionEligible: boolean }> };
    expect(status.archives).toHaveLength(1);
    expect(status.archives[0]?.archiveId).toBe(first.archives[0]?.archiveId);
    expect(status.archives[0]?.deletionEligible).toBe(false);
  });

  it('refuses conflicting receipts without partial writes and never modifies originals', async () => {
    const dir = await stateDir();
    const work = await mkdtemp(join(tmpdir(), 'sa-l1-orig-'));
    const localPath = join(work, 'keep.tar.zst');
    await writeFile(localPath, 'original-bytes-must-survive');
    const before = await stat(localPath);
    const withDigest = (digest: string) => entry(KEYS[3]!, {
      local: { path: localPath },
      remoteReceipt: { versionId: 'v-1', etag: null, ciphertextSizeBytes: 5, ciphertextSha256: digest, ciphertextSha256Excerpt: null, retentionMode: null, retentionUntil: null },
    });
    await registerLegacyArchives({ manifest: manifestOf([withDigest('a'.repeat(64))]), stateDir: dir });
    const conflict = manifestOf([withDigest('b'.repeat(64)), entry(KEYS[0]!)]);
    await expect(registerLegacyArchives({ manifest: conflict, stateDir: dir })).rejects.toThrow(/conflict/i);
    const out: string[] = [];
    await runSessionArchiveCli(['session-archive', 'status', '--state-dir', dir, '--json'], { stdout: (s) => out.push(s) });
    expect(JSON.parse(out.join('')).archives).toHaveLength(1);
    expect(await readFile(localPath, 'utf8')).toBe('original-bytes-must-survive');
    expect((await stat(localPath)).mtimeMs).toBe(before.mtimeMs);
  });

  it('dry-runs without creating a ledger and executes with a private ledger', async () => {
    const dir = await stateDir();
    const manifestPath = join(dir, '..', 'manifest.json');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(join(dir, '..'), { recursive: true });
    await writeFile(manifestPath, JSON.stringify({ schema: 'legacy-adoption-v1', namespace: { namespaceId: 'ns-real-1', bucket: 'sentropic-session-archive', prefix: PREFIX }, entries: [entry(KEYS[0]!)] }));
    const dryOut: string[] = [];
    expect(await runSessionArchiveCli(['session-archive', 'register-legacy', '--manifest', manifestPath, '--state-dir', dir, '--json'], { stdout: (s) => dryOut.push(s) })).toBe(0);
    expect(JSON.parse(dryOut.join('')).dryRun).toBe(true);
    expect(existsSync(join(dir, SESSION_ARCHIVE_LEDGER_FILE))).toBe(false);
    expect(await runSessionArchiveCli(['session-archive', 'register-legacy', '--manifest', manifestPath, '--state-dir', dir, '--execute', '--json'], { stdout: () => undefined })).toBe(0);
    const dbStat = statSync(join(dir, SESSION_ARCHIVE_LEDGER_FILE));
    expect(dbStat.mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });
});
