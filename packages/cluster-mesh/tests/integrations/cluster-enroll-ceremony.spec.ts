import { serve } from '@hono/node-server';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { enrollmentFailure } from '../../src/workstation/cluster-enroll/messages.js';
import { runWorkstationCli } from '../../src/workstation/cli.js';
import { openEnrolmentCeremony } from '../../src/workstation/enrolment-client/ceremony.js';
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

describe('ceremony open over a real Node server', () => {
  it('opens a ceremony and reports typed refusals in English and French', async () => {
    const site = await enrollmentSite();
    const server = serve({ fetch: site.firstSite.app.fetch, hostname: '127.0.0.1', port: 0 });
    try {
      const address = await new Promise<AddressInfo>((resolve, reject) => {
        if (server.listening) {
          resolve(server.address() as AddressInfo);
          return;
        }
        server.once('listening', () => resolve(server.address() as AddressInfo));
        server.once('error', reject);
      });
      const base = `http://127.0.0.1:${address.port}`;
      const fetchImpl: typeof fetch = (input, init) => {
        const url = new URL(String(input));
        return url.origin === site.origin
          ? fetch(`${base}${url.pathname}${url.search}`, init)
          : site.network(input, init);
      };
      const open = (accessToken: string, userId = 'user-1') => openEnrolmentCeremony({
        stateRootDir: site.dir,
        profile: site.profile,
        userId,
        accessToken,
        deviceName: 'test-workstation',
        clientMeta: { clientVersion: '0.62.0', platform: process.platform, arch: process.arch },
        fetchImpl,
      });

      const opened = await open(site.accessToken);
      expect(opened.open.ceremonyRef).toBeTruthy();

      site.setIssuerAvailable(false);
      const unavailable = await open(site.accessToken).catch(error => error);
      expect(unavailable).toBeInstanceOf(Error);
      expect(enrollmentFailure(unavailable, false)).toBe(
        'The site could not verify your sign-in because its sign-in service is unavailable. Try again in a few minutes.',
      );
      expect(enrollmentFailure(unavailable, true)).toBe(
        'Le site n’a pas pu vérifier votre connexion, car son service de connexion est indisponible. Réessayez dans quelques minutes.',
      );

      site.setIssuerAvailable(true);
      const otherAccount = await open(site.accessToken, 'user-2').catch(error => error);
      expect(enrollmentFailure(otherAccount, false)).toBe(
        'The site refused this workstation sign-in. Sign in again with the account that owns the site.',
      );

      const badToken = site.accessToken.slice(0, site.accessToken.lastIndexOf('.') + 1) + Buffer.alloc(64).toString('base64url');
      const refused = await open(badToken).catch(error => error);
      expect(refused).toBeInstanceOf(Error);
      expect(enrollmentFailure(refused, false)).toBe(
        'The site refused this workstation sign-in. Sign in again with the account that owns the site.',
      );
      expect(enrollmentFailure(refused, true)).toBe(
        'Le site a refusé la connexion de ce poste de travail. Reconnectez-vous avec le compte propriétaire du site.',
      );
    } finally {
      if ('closeAllConnections' in server && typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});

describe('ceremony refusal without a usable cause', () => {
  const big = '{"code":"issuer-unavailable","pad":"' + 'x'.repeat(5000) + '"}';
  it.each([
    ['a declared length above the limit', big, { 'content-length': String(big.length) }],
    ['a longer body than the limit', big, {}],
    ['invalid JSON', '{"code":', {}],
    ['a code outside the list', '{"code":"something-else"}', {}],
    ['a body that is not an object', '["issuer-unavailable"]', {}],
  ])('keeps the plain sentence and closes the answer: %s', async (_name, text, headers) => {
    const site = await enrollmentSite();
    let closed = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode(text)); if (text !== big) { closed = true; controller.close(); } },
      cancel() { closed = true; },
    });
    const error = await openEnrolmentCeremony({
      stateRootDir: site.dir, profile: site.profile, userId: 'user-1', accessToken: site.accessToken,
      deviceName: 'test-workstation', clientMeta: { clientVersion: '0.62.0', platform: process.platform, arch: process.arch },
      fetchImpl: async () => new Response(body, { status: 503, headers }),
    }).catch(failure => failure);
    expect(enrollmentFailure(error, false)).toBe('The enrollment request received HTTP 503.');
    expect(closed).toBe(true);
  });
});
