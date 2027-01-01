import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { runWorkstationCli } from '../../src/workstation/cli.js';
import { authFilePath, writeAuth } from '../../src/workstation/enrolment-client/auth-token.js';
import { resolveEnrolmentRecordPath } from '../../src/workstation/enrolment-client/enrolment-record.js';
import { acquireRunnerLock } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-lock.js';
import { resolveRemoteUpPaths } from '../../src/workstation/local/h2a/runtime/remote-agent/up-runner.js';
import { enrollmentSite } from './fixtures/cluster-enroll.js';

vi.mock('@sentropic/cluster-mesh/node-enrolment', () => import('../../src/node-enrolment/index.js'));

it('refuses enrolment without an interactive terminal', async () => {
  const errors: string[] = [];
  const result = await runWorkstationCli(['cluster', 'enroll'], {
    env: { LANG: 'fr_CA.UTF-8' },
    err: line => errors.push(line),
  });
  expect(result).toBe(1);
  expect(errors).toEqual(['L’inscription exige un terminal interactif.']);
});

it('advertises the site and pin options', async () => {
  const messages: string[] = [];
  expect(await runWorkstationCli(['cluster', 'enroll', '--help'], { out: line => messages.push(line) })).toBe(0);
  expect(messages.join(' ')).toContain('[--site <https-origin>]');
  expect(messages.join(' ')).toContain('--profile <https-url> --sha256 <64-hex>');
});

it('discovers the production profile by default and reports HTTP errors', async () => {
  const errors: string[] = [];
  const fetchImpl = vi.fn<typeof fetch>(async () => new Response(null, { status: 503 }));
  expect(await runWorkstationCli(['cluster', 'enroll'], {
    env: { HOME: '/unused-by-profile-failure' }, err: line => errors.push(line),
    enrollment: { interactive: true, ask: vi.fn(), fetchImpl },
  })).toBe(1);
  expect(fetchImpl).toHaveBeenCalledWith('https://remote.sent-tech.ca/enrolment/v1/profile', expect.anything());
  expect(errors).toEqual(['The enrollment request received HTTP 503.']);
});

it('enrolls against the Remote routes and starts from the isolated record', async () => {
  const { origin, secondOrigin, firstSite, secondSite, issuer, profile, accessToken, env, other,
    dir, otherDir, network, exchanges, setIssuerAvailable } = await enrollmentSite();
  const recordPath = resolveEnrolmentRecordPath(dir);
  const lines: string[] = [];
  const errors: string[] = [];
  const systemctl = vi.fn();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeAuth({ server: 'https://another.example.test', issuer, accessToken: 'untouched' }, otherDir);
  const otherAuth = readFileSync(authFilePath(otherDir), 'utf8');
  const ask = vi.fn(async () => 'cancel');
  const run = (at = origin, flags: string[] = []) => {
    lines.length = 0;
    errors.length = 0;
    let approved = false;
    return runWorkstationCli(['cluster', 'enroll', '--site', at, ...flags], {
      env, uid: process.getuid!(), systemctl, out: line => lines.push(line), err: line => errors.push(line),
      enrollment: { interactive: true, ask, fetchImpl: network, async readPhoneCallback() {
        const address = new URL(lines.find(line => line.startsWith('Open this sign-in'))!.split(' ').at(-1)!);
        expect(address.searchParams.get('code_challenge_method')).toBe('S256');
        const callback = new URL(address.searchParams.get('redirect_uri')!);
        callback.searchParams.set('state', address.searchParams.get('state')!);
        callback.searchParams.set('code', 'test-code');
        return callback.href;
      }, async sleepImpl() {
        if (approved) return;
        const address = lines.join('\n').match(/https:\/\/\S+ceremonyRef=\S+/)?.[0];
        const ceremonyRef = new URL(address!).searchParams.get('ceremonyRef')!;
        const code = lines.findLast(line => line.startsWith('Code: '))!.slice(6);
        const site = at === origin ? firstSite : secondSite;
        await site.approve(ceremonyRef, code);
        approved = true;
      } },
    });
  };
  expect(await run(), errors.join('\n')).toBe(0);
  expect(exchanges()).toBe(1);
  setIssuerAvailable(false);
  expect(await run()).toBe(1);
  expect(errors).toEqual(['The site could not verify your sign-in because its sign-in service is unavailable. Try again in a few minutes.']);
  expect(exchanges()).toBe(1);
  setIssuerAvailable(true);
  expect(await run(), errors.join('\n')).toBe(0);
  expect(lines.join('\n')).not.toContain(accessToken);
  const original = readFileSync(recordPath, 'utf8');
  const runner = acquireRunnerLock({ configDir: dir, env, waitMs: 0 });
  if (!runner.ok) throw new Error(runner.reason);
  try {
    expect(await run()).toBe(1);
    expect(errors.join(' ')).toContain('h2a remote down');
    expect(readFileSync(recordPath, 'utf8')).toBe(original);
  } finally {
    runner.handle.release();
  }
  expect(await run(secondOrigin)).toBe(1);
  expect(errors.join(' ')).toContain('--replace');
  expect(await run(secondOrigin, ['--replace'])).toBe(1);
  expect(errors).toEqual(['Replacement was refused.']);
  expect(readFileSync(recordPath, 'utf8')).toBe(original);
  const profilePin = createHash('sha256').update(JSON.stringify(profile)).digest('hex');
  expect(await run(origin, ['--profile', origin + '/enrolment/v1/profile', '--sha256', profilePin]), errors.join('\n')).toBe(0);
  const record = JSON.parse(readFileSync(recordPath, 'utf8'));
  expect(record.enrolmentRef).not.toBe(JSON.parse(original).enrolmentRef);
  expect(exchanges()).toBe(1);
  expect(statSync(recordPath).mode & 0o777).toBe(0o600);
  expect(resolveRemoteUpPaths({ env })).toMatchObject({ ok: true, enrolment: { enrolmentRef: record.enrolmentRef } });
  expect(resolveRemoteUpPaths({ env: other })).toMatchObject({ ok: false, reason: 'requires-enrolment' });
  expect(readFileSync(authFilePath(otherDir), 'utf8')).toBe(otherAuth);
  const badToken = accessToken.slice(0, accessToken.lastIndexOf('.') + 1) + Buffer.alloc(64).toString('base64url');
  writeAuth({ server: origin, issuer, accessToken: badToken }, dir);
  expect(await run(), errors.join('\n')).toBe(0);
  expect(exchanges()).toBe(2);
  ask.mockResolvedValueOnce('replace');
  expect(await run(secondOrigin, ['--replace']), errors.join('\n')).toBe(0);
  expect(resolveRemoteUpPaths({ env })).toMatchObject({ ok: true, enrolment: { publicOrigin: secondOrigin } });
  expect(exchanges()).toBe(3);
  expect(existsSync(env.XDG_STATE_HOME)).toBe(false);
  expect(existsSync(env.XDG_RUNTIME_DIR)).toBe(false);
  expect(existsSync(env.H2A_ROOT)).toBe(false);
  expect(existsSync(other.XDG_STATE_HOME)).toBe(false);
  expect(systemctl).not.toHaveBeenCalled();
});
