// Lot 1 RED 1.1, 1.2, 1.4 and the ledger half of 1.5 (DESIGN-r4-clean §13).
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { mkdtemp, readFile, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { parseLegacyAdoptionManifest } from '../../src/session-archive/manifest.js';
import { registerLegacyArchives } from '../../src/session-archive/register.js';
import { runSessionArchiveCli } from '../../src/session-archive/cli.js';
import { SESSION_ARCHIVE_LEDGER_FILE } from '../../src/session-archive/ledger.js';

const PREFIX = 'sessions/antoinefa-ROG-Flow-Z13-GZ302EA-GZ302EA/';
const KEYS = [
  'vibe/2026-12/archive-sessions-before-20261202.tar.zst.enc',
  'muse/2026-12/archive-sessions-before-20261202.tar.zst.enc',
  'claude/2026-12/archive-transcripts-20261110-20261126.tar.zst.enc',
  'claude/2026-12/archive-transcripts-before-20261108.tar.zst.enc',
];
const shaOf = async (path: string) => createHash('sha256').update(await readFile(path)).digest('hex');
// The ledger runs with synchronous=FULL (section 8.1); first writes in a cold
// container can stall on host fsync far beyond the default test timeout.
const LEDGER_TIMEOUT = 180_000;
const entry = (suffix: string, extra: Record<string, unknown> = {}) => ({
  objectKey: PREFIX + suffix, tool: suffix.split('/')[0],
  crypto: { format: 'SAE1', kid: 'k1-2026-12-10' },
  remoteReceipt: { versionId: null, etag: null, ciphertextSizeBytes: 100, ciphertextSha256: null, ciphertextSha256Excerpt: '8e07733f…aa35f', retentionMode: 'GOVERNANCE', retentionUntil: '2027-12-10' },
  plaintext: { compressedSizeBytes: null, compressedSha256: null, compressedSha256Excerpt: null },
  local: { path: null }, placement: { sourceRoot: null, sessionIds: [] },
  completeness: 'UNKNOWN', provenance: { receiptRefs: ['runbook'], evidenceLevels: ['OPERATOR_REPORTED'] },
  ...extra,
});
const manifestOf = (entries: ReturnType<typeof entry>[]) => parseLegacyAdoptionManifest(JSON.stringify({
  schema: 'legacy-adoption-v1',
  namespace: { namespaceId: 'ns-real-1', bucket: 'sentropic-session-archive', prefix: PREFIX },
  entries,
}));

const dirs: string[] = [];
const stateDir = async () => { const dir = join(await mkdtemp(join(tmpdir(), 'sa-l1-')), 'state'); dirs.push(dir); return dir; };
afterEach(() => { for (const key of Object.keys(process.env)) if (key.startsWith('SESSION_ARCHIVE_S3_')) delete process.env[key]; });

describe('registration (RED 1.1)', () => {
  it('registers four archives with exactly zero remote calls and absent credentials', { timeout: LEDGER_TIMEOUT }, async () => {
    const calls = { count: 0 };
    const probe = new Proxy({}, { get: (_t, prop) => async () => { calls.count += 1; throw new Error(`unexpected remote call ${String(prop)}`); } });
    const report = await registerLegacyArchives({ manifest: manifestOf(KEYS.map((key) => entry(key))), stateDir: await stateDir(), remoteProbe: probe });
    expect(report.archives).toHaveLength(4);
    expect(report.networkCalls).toBe(0);
    expect(calls.count).toBe(0);
    for (const archive of report.archives) {
      expect(archive.status).toBe('ADOPTION_PENDING');
      expect(archive.deletionEligible).toBe(false);
      expect(archive.missingFields).toContain('remoteReceipt.versionId');
      expect(archive.missingFields).toContain('remoteReceipt.ciphertextSha256');
    }
    const srcDir = fileURLToPath(new URL('../../src/session-archive/', import.meta.url));
    const source = readdirSync(srcDir).filter((f) => f.endsWith('.ts')).map((f) => readFileSync(join(srcDir, f), 'utf8')).join('\n');
    expect(source).not.toMatch(/@aws-sdk|from\s+['"]node:https?['"]|\bfetch\s*\(/);
  });
});

describe('registration (RED 1.2)', () => {
  it('detects mismatching operator receipts against independently computed local hashes', { timeout: LEDGER_TIMEOUT }, async () => {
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
  it('preserves identity, evidence and holds across repeats and restart', { timeout: LEDGER_TIMEOUT }, async () => {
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

  it('refuses conflicting receipts without partial writes and never modifies originals', { timeout: LEDGER_TIMEOUT }, async () => {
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

  it('dry-runs without creating a ledger and executes with a private ledger', { timeout: LEDGER_TIMEOUT }, async () => {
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
