// Operational acceptance (Lot 1): the four uploads reported in the runbook
// are planned and then registered offline. Sizes and truncated excerpts are
// operator-reported; version IDs, ETags and full digests are absent, so every
// archive must stay ADOPTION_PENDING with a deletion-ineligibility hold.
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runSessionArchiveCli } from '../../src/session-archive/cli.js';
import { SESSION_ARCHIVE_LEDGER_FILE } from '../../src/session-archive/ledger.js';
import { planLegacyRegistration } from '../../src/session-archive/register.js';
import { installNetworkDeny } from './offline-guard.js';
import { RUNBOOK_ACCEPTANCE, RUNBOOK_PREFIX, RUNBOOK_UPLOADS, runbookManifest, runbookManifestText } from './runbook-fixture.js';

const MISSING = [
  'remoteReceipt.versionId', 'remoteReceipt.etag',
  'remoteReceipt.ciphertextSha256', 'plaintext.compressedSha256', 'local.path',
];

// Same tmpfs test medium as register-legacy.spec.ts (BLOCKER 3 probe:
// container overlay fsyncs measured 2.4-11.4s each; logic under test is
// unchanged, production durability stays synchronous=FULL).
const tempBase = existsSync('/dev/shm') ? '/dev/shm' : tmpdir();
const tempDirs: string[] = [];
const makeTemp = async (prefix: string): Promise<string> => {
  const dir = await mkdtemp(join(tempBase, prefix));
  tempDirs.push(dir);
  return dir;
};
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe('runbook acceptance dry run', () => {  it('plans the four reported uploads with missing evidence kept unknown', async () => {
    const report = await planLegacyRegistration({ manifest: runbookManifest() });
    expect(report.dryRun).toBe(true);
    expect(report.persisted).toBe(false);
    expect(report.networkCalls).toBe(0);
    expect(report.archives).toHaveLength(4);
    for (const archive of report.archives) {
      expect(archive.status).toBe('ADOPTION_PENDING');
      expect(archive.completeness).toBe('UNKNOWN');
      expect(archive.deletionEligible).toBe(false);
      expect(archive.localObserved).toBeNull();
      expect(archive.missingFields).toEqual(expect.arrayContaining(MISSING));
      expect(archive.missingFields).not.toContain('remoteReceipt.ciphertextSizeBytes');
      expect(archive.evidenceLevels).toEqual(['OPERATOR_REPORTED']);
    }
    expect(new Set(report.archives.map((archive) => archive.archiveId)).size).toBe(4);
  });
});

describe('operational acceptance status (Lot 1)', () => {
  it('stays unmet: no operational ledger and no retained archive hashed here', () => {
    expect(RUNBOOK_ACCEPTANCE).toEqual({ operationalLedger: false, retainedArchivesHashed: false, status: 'UNMET' });
    // The fixture never claims evidence the runbook does not carry: no local
    // path to hash, no version id, operator-reported evidence only.
    for (const archive of runbookManifest().entries) {
      expect(archive.local.path).toBeNull();
      expect(archive.remoteReceipt.versionId).toBeNull();
      expect(archive.provenance.evidenceLevels).toEqual(['OPERATOR_REPORTED']);
    }
  });
});

describe('runbook acceptance execution', () => {
  it('registers the four uploads through the CLI and reports them back', async () => {
    const work = await makeTemp('sa-l1-acceptance-');
    const stateDir = join(work, 'state');
    await mkdir(stateDir);
    const manifestPath = join(work, 'manifest.json');
    await writeFile(manifestPath, runbookManifestText());
    const deny = installNetworkDeny();
    try {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runSessionArchiveCli(
        ['session-archive', 'register-legacy', '--manifest', manifestPath, '--state-dir', stateDir, '--execute', '--json'],
        { stdout: (text) => out.push(text), stderr: (text) => err.push(text) },
      );
      expect(err.join('')).toBe('');
      expect(code).toBe(0);
      const report = JSON.parse(out.join('')) as { persisted: boolean; networkCalls: number; archives: Array<{ objectKey: string; status: string; deletionEligible: boolean; missingFields: string[] }> };
      expect(report.persisted).toBe(true);
      expect(report.networkCalls).toBe(0);
      expect(report.archives.map((archive) => archive.objectKey)).toEqual(RUNBOOK_UPLOADS.map((upload) => RUNBOOK_PREFIX + upload.key));
      for (const archive of report.archives) {
        expect(archive.status).toBe('ADOPTION_PENDING');
        expect(archive.deletionEligible).toBe(false);
        expect(archive.missingFields).toEqual(expect.arrayContaining(MISSING));
      }
      expect(existsSync(join(stateDir, SESSION_ARCHIVE_LEDGER_FILE))).toBe(true);
      const statusOut: string[] = [];
      expect(await runSessionArchiveCli(['session-archive', 'status', '--state-dir', stateDir, '--json'], { stdout: (text) => statusOut.push(text) })).toBe(0);
      const status = JSON.parse(statusOut.join('')) as { archives: Array<{ status: string; deletionEligible: boolean }> };
      expect(status.archives).toHaveLength(4);
      for (const archive of status.archives) {
        expect(archive.status).toBe('ADOPTION_PENDING');
        expect(archive.deletionEligible).toBe(false);
      }
      expect(deny.attempts).toEqual([]);
    } finally {
      deny.restore();
    }
  });
});
