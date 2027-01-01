import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { runWorkstationCli } from '../../src/workstation/cli.js';
import { resolveEnrolmentRecordPath } from '../../src/workstation/enrolment-client/enrolment-record.js';
import { armRemote } from '../../src/workstation/local/remote-setting.js';
import { localServicePaths } from '../../src/workstation/local/paths.js';
import { enrollmentSite } from './fixtures/cluster-enroll.js';

vi.mock('@sentropic/cluster-mesh/node-enrolment', () => import('../../src/node-enrolment/index.js'));

type Site = Awaited<ReturnType<typeof enrollmentSite>>;

const runEnroll = async (site: Site, behavior: 'approve' | 'deny' | 'expire') => {
  const { origin, firstSite, env, dir, network } = site;
  const lines: string[] = [];
  const errors: string[] = [];
  const result = await runWorkstationCli(['cluster', 'enroll', '--site', origin], {
    env, uid: process.getuid!(), out: line => lines.push(line), err: line => errors.push(line),
    enrollment: { interactive: true, ask: vi.fn(), fetchImpl: network, async readPhoneCallback() {
      const address = new URL(lines.find(line => line.startsWith('Open this sign-in'))!.split(' ').at(-1)!);
      const callback = new URL(address.searchParams.get('redirect_uri')!);
      callback.searchParams.set('state', address.searchParams.get('state')!);
      callback.searchParams.set('code', 'test-code');
      return callback.href;
    }, async sleepImpl() {
      const address = lines.join('\n').match(/https:\/\/\S+ceremonyRef=\S+/)?.[0];
      const ceremonyRef = new URL(address!).searchParams.get('ceremonyRef')!;
      const code = lines.findLast(line => line.startsWith('Code: '))!.slice(6);
      if (behavior === 'approve') await firstSite.approve(ceremonyRef, code);
      else if (behavior === 'deny') await firstSite.deny(ceremonyRef, code);
      else site.advanceClockMs(601_000); // 'expire': run the site clock past the ceremony expiry.
    } },
  });
  return { result, lines, errors, recordPath: resolveEnrolmentRecordPath(dir) };
};

describe('a refused or expired ceremony keeps the existing record', () => {
  it('keeps the record byte-identical when the approval page refuses the ceremony', async () => {
    const site = await enrollmentSite();
    const first = await runEnroll(site, 'approve');
    expect(first.result, first.errors.join('\n')).toBe(0);
    const original = readFileSync(first.recordPath, 'utf8');
    const refused = await runEnroll(site, 'deny');
    expect(refused.result).toBe(1);
    expect(refused.errors.join(' ')).toContain('refused');
    expect(readFileSync(refused.recordPath, 'utf8')).toBe(original);
  });

  it('keeps the record byte-identical when the ceremony expires before approval', async () => {
    const site = await enrollmentSite();
    const first = await runEnroll(site, 'approve');
    expect(first.result, first.errors.join('\n')).toBe(0);
    const original = readFileSync(first.recordPath, 'utf8');
    const expired = await runEnroll(site, 'expire');
    expect(expired.result).toBe(1);
    expect(expired.errors.join(' ')).toContain('expired');
    expect(readFileSync(expired.recordPath, 'utf8')).toBe(original);
  });
});

describe('armed automatic start refuses enrollment', () => {
  it('refuses with the remote-down remedy while the automatic start switch is armed', async () => {
    const site = await enrollmentSite();
    const first = await runEnroll(site, 'approve');
    expect(first.result, first.errors.join('\n')).toBe(0);
    const original = readFileSync(first.recordPath, 'utf8');
    const { env, dir } = site;
    const stateDir = localServicePaths(env, process.getuid!(), 'remote').stateDir;
    armRemote(env, () => ({
      root: join(stateDir, 'root'), configDir: dir, clusterId: 'test-site',
      pairing: 'a'.repeat(64),
    }));
    const refused = await runEnroll(site, 'approve');
    expect(refused.result).toBe(1);
    expect(refused.errors.join(' ')).toContain('h2a remote down');
    expect(readFileSync(refused.recordPath, 'utf8')).toBe(original);
  });
});
