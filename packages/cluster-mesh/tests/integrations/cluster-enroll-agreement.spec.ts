import { existsSync } from 'node:fs';
import { expect, it, onTestFinished, vi } from 'vitest';
import { runWorkstationCli } from '../../src/workstation/cli.js';
import { resolveEnrolmentRecordPath } from '../../src/workstation/enrolment-client/enrolment-record.js';
import { enrollmentSite } from './fixtures/cluster-enroll.js';

vi.mock('@sentropic/cluster-mesh/node-enrolment', () => import('../../src/node-enrolment/index.js'));

type Site = Awaited<ReturnType<typeof enrollmentSite>>;

const enroll = async (site: Site, lang = 'C') => {
  const lines: string[] = [];
  const errors: string[] = [];
  const hosts: string[] = [];
  const readPhoneCallback = vi.fn(async () => {
    const address = new URL(lines.find(line => line.startsWith('Open this sign-in'))!.split(' ').at(-1)!);
    const callback = new URL(address.searchParams.get('redirect_uri')!);
    callback.searchParams.set('state', address.searchParams.get('state')!);
    callback.searchParams.set('code', 'test-code');
    return callback.href;
  });
  const result = await runWorkstationCli(['cluster', 'enroll', '--site', site.origin], {
    env: { ...site.env, LANG: lang }, uid: process.getuid!(), out: line => lines.push(line), err: line => errors.push(line),
    enrollment: { interactive: true, ask: vi.fn(), readPhoneCallback, fetchImpl: (input, init) => {
      hosts.push(new URL(String(input)).hostname);
      return site.network(input, init);
    }, async sleepImpl() {
      const ceremonyRef = new URL(lines.join('\n').match(/https:\/\/\S+ceremonyRef=\S+/)![0]).searchParams.get('ceremonyRef')!;
      await site.firstSite.approve(ceremonyRef, lines.findLast(line => line.startsWith('Code: '))!.slice(6));
    } },
  });
  return { result, lines, errors, hosts, readPhoneCallback };
};
const redirect = (location: string) => new Response(null, { status: 302, headers: { location } });
const returned = (url: URL, error: string) => {
  const target = new URL(url.searchParams.get('redirect_uri')!);
  target.searchParams.set('error', error);
  return redirect(target.href);
};

it.each([
  ['a redirect to the sign-in page', (_: URL, issuer: string) => redirect(issuer + '/auth/login?continue=sealed')],
  ['a relative redirect', () => redirect('/auth/login')],
  ['the sign-in page itself', () => new Response('<form>')],
])('goes on after %s with the address it checked', async (_name, answer) => {
  const site = await enrollmentSite();
  site.answerAuthorize(url => answer(url, site.issuer));
  const run = await enroll(site);
  expect(run.result, run.errors.join('\n')).toBe(0);
  expect(site.authorizeRequests).toHaveLength(1);
  const checked = site.authorizeRequests[0]!;
  expect(run.lines[0]).toBe('Open this sign-in address in your browser or on your phone: ' + checked.href);
  expect(checked.searchParams.get('resource')).toBe(site.origin + '/enrolment/v1');
  expect(new Set(run.hosts)).toEqual(new Set(['remote.example.test', 'identity.example.test', '127.0.0.1']));
});

const refused = async (site: Site, lang?: string) => {
  const run = await enroll(site, lang);
  expect(run.result).toBe(1);
  expect(run.lines).toEqual([]);
  expect(run.readPhoneCallback).not.toHaveBeenCalled();
  expect(site.exchanges()).toBe(0);
  expect(new Set(run.hosts)).toEqual(new Set(['remote.example.test', 'identity.example.test']));
  expect(existsSync(resolveEnrolmentRecordPath(site.dir))).toBe(false);
  expect(run.errors).toHaveLength(1);
  return run.errors[0]!;
};

it.each([
  ['a 400', () => Response.json({ error: 'invalid_request' }, { status: 400 })],
  ['invalid_target at the return address', (url: URL) => returned(url, 'invalid_target')],
  ['invalid_scope at the return address', (url: URL) => returned(url, 'invalid_scope')],
])('names the client, the resource and the issuer after %s', async (_name, answer) => {
  const site = await enrollmentSite();
  site.answerAuthorize(answer);
  const values = ['workstation-client', site.origin + '/enrolment/v1', site.issuer];
  const english = await refused(site);
  const french = await refused(site, 'fr_CA.UTF-8');
  for (const value of values) for (const message of [english, french]) expect(message).toContain(value);
  expect(english).toMatch(/^The site and its sign-in service do not agree on this workstation\. Call the operator/);
  expect(french).toMatch(/^Le site et son service de connexion ne s’accordent pas sur ce poste de travail\. Appelez l’opérateur/);
});

const unreachable = 'The sign-in service could not be reached; check the network and try again.';

it.each([503, 407, 408, 429])('reports an unreachable sign-in service after a %i, in both languages', async status => {
  const site = await enrollmentSite();
  site.answerAuthorize(() => new Response(null, { status }));
  expect(await refused(site)).toBe(unreachable);
  expect(await refused(site, 'fr_CA.UTF-8')).toBe('Le service de connexion est injoignable ; vérifiez le réseau et réessayez.');
});

it('gives up on a silent sign-in service after 15 seconds', async () => {
  const site = await enrollmentSite();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  // The native time limit ignores the fake clock: give it one that follows it.
  const limit = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException('timed out', 'TimeoutError')), ms);
    return controller.signal;
  });
  onTestFinished(() => { limit.mockRestore(); vi.useRealTimers(); });
  const asked = Promise.withResolvers<AbortSignal>();
  site.answerAuthorize((_url, init) => new Promise((_resolve, reject) => {
    const signal = init!.signal!;
    signal.addEventListener('abort', () => reject(signal.reason));
    asked.resolve(signal);
  }));
  const run = refused(site);
  const signal = await asked.promise;
  vi.advanceTimersByTime(14_999);
  expect(signal.aborted).toBe(false);
  vi.advanceTimersByTime(1);
  expect(signal.aborted).toBe(true);
  expect(await run).toBe(unreachable);
});

it.each([
  ['a redirect to another host', () => redirect('https://other.example.test/auth/login')],
  ['a redirect without an address', () => new Response(null, { status: 302 })],
  ['a code at the return address', (url: URL) => redirect(url.searchParams.get('redirect_uri')! + '?code=early')],
  ['a 404', () => new Response(null, { status: 404 })],
])('refuses %s without following it', async (_name, answer) => {
  const site = await enrollmentSite();
  site.answerAuthorize(answer);
  expect(await refused(site)).toBe('The sign-in service sent an answer that cannot be used.');
});
