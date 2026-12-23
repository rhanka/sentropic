import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { generateNodeKey } from '../../src/workstation/enrolment-client/index.js';
import { SITE_ENROLMENT_USAGE, runSiteEnrolment } from '../../src/workstation/enrolment-client/site-enrolment-cli.js';
import { runLocalCli } from '../../src/workstation/local/cli.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function setup(mode = 0o600) {
  const home = mkdtempSync(join(tmpdir(), 'cm-site-cli-'));
  dirs.push(home);
  const env = { HOME: home };
  const key = generateNodeKey({ env });
  if (key.state !== 'present') throw new Error('test key');
  const subject = join(home, 'subject');
  writeFileSync(subject, 'owner-subject\n');
  chmodSync(subject, mode);
  const lines: string[] = [];
  const print = (line: string) => { lines.push(line); };
  const bodies: Record<string, unknown>[] = [];
  const replies: unknown[] = [
    { ceremonyRef: 'cerem_1', code: 'ABCD234567', pollNonce: 'n0', expiresAt: '2027-01-01T00:10:00.000Z', fingerprint: key.fingerprint },
    { status: 'enrolled', pollNonce: 'n1', enrolmentRef: 'er_1', hardExpiresAt: '2027-03-01T00:00:00.000Z', refreshExpiresAt: '2027-01-15T00:00:00.000Z' }];
  const fetchImpl: typeof fetch = async (_url, init) => { bodies.push(JSON.parse(String(init?.body))); return Response.json(replies.shift()); };
  const deps = { env, uid: process.getuid!(), out: print, err: print, ask: async () => 'yes', fetchImpl };
  const argv = (file = subject) => ['--mesh', 'remote-prod', '--site', 'https://remote.sent-tech.ca', '--node', key.nodeId,
    '--fingerprint', key.fingerprint, '--subject-file', file];
  return { home, subject, lines, bodies, deps, argv };
}

it('prints the reference and the four settings, and never the subject', async () => {
  const { lines, bodies, deps, argv } = setup();
  expect(await runSiteEnrolment(argv(), deps)).toBe(0);
  expect(bodies[0]!.userId).toBe('owner-subject');
  expect(lines.slice(-5, -1)).toEqual(['export H2A_REMOTE_ENDPOINT=wss://remote.sent-tech.ca/trunk/v1', 'export H2A_REMOTE_MESH_ID=remote-prod',
    'export H2A_REMOTE_TENANT_ID=sentropic', 'export H2A_REMOTE_ENROLMENT_REF=er_1']);
  expect(lines.at(-1)).toMatch(/until about \d{4}-\d\d-\d\dT.*approve again/u);
  expect(lines.join('\n')).not.toContain('owner-subject');
});

it.each([0o644, 0o640, 0o400])('refuses a subject file with mode %o', async (mode) => {
  const { lines, bodies, deps, argv } = setup(mode);
  expect(await runSiteEnrolment(argv(), deps)).toBe(1);
  expect(lines.join('\n')).toContain('subject-file-unsafe');
  expect(bodies).toEqual([]);
});

it('refuses a link, a missing file, missing options and remote control turned off', async () => {
  const { home, subject, lines, bodies, deps, argv } = setup();
  symlinkSync(subject, join(home, 'link'));
  expect(await runSiteEnrolment(argv(join(home, 'link')), deps)).toBe(1);
  expect(await runSiteEnrolment(argv(join(home, 'absent')), deps)).toBe(1);
  expect(await runSiteEnrolment(argv(), { ...deps, env: { ...deps.env, H2A_REMOTE_OFF: '1' } })).toBe(1);
  lines.length = 0;
  expect(await runSiteEnrolment(argv().slice(2), deps)).toBe(2);
  expect(await runSiteEnrolment([...argv(), '--subject', 'typed'], deps)).toBe(2);
  expect(lines).toEqual([SITE_ENROLMENT_USAGE, SITE_ENROLMENT_USAGE]);
  expect(bodies).toEqual([]);
});

it.each([
  [400, 'invalid-request', 'check the subject file'], [400, 'browser-refused', 'without this proxy'],
  [403, 'binding-mismatch', 'its operator'], [429, 'ceremony_busy', 'wait 10 minutes'],
])('says what to do after %i %s', async (status, code, action) => {
  const { lines, deps, argv } = setup();
  expect(await runSiteEnrolment(argv(), { ...deps, fetchImpl: async () => Response.json({ code }, { status }) })).toBe(1);
  expect(lines.at(-1)).toContain(`${code}: `);
  expect(lines.at(-1)).toContain(action);
});

it('is the `enroll` command of cluster-mesh', async () => {
  const lines: string[] = [];
  expect(await runLocalCli(['enroll'], { err: (line) => { lines.push(line); } })).toBe(2);
  expect(lines).toEqual([SITE_ENROLMENT_USAGE]);
});
