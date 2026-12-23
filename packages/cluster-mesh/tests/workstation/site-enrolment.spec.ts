import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseCeremonyOpenRequest } from '../../src/node-enrolment/wire.js';
import { enrolOnSite, generateNodeKey, type SiteEnrolmentOptions } from '../../src/workstation/enrolment-client/index.js';

const ORIGIN = 'https://remote.sent-tech.ca';
const SUBJECT = '0f0e0d0c-1111-4222-8333-444455556666';
const OPEN = { ceremonyRef: 'cerem_1', code: 'ABCD234567', pollNonce: 'n0', expiresAt: '2027-01-01T00:10:00.000Z' };
const LEASE = { hardExpiresAt: '2027-03-01T00:00:00.000Z', refreshExpiresAt: '2027-01-15T00:00:00.000Z' };
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function snapshot(dir: string): string[] {
  return (readdirSync(dir, { recursive: true }) as string[]).sort().map((name) => {
    const { mode, mtimeMs, ino } = statSync(join(dir, name));
    return [name, mode, mtimeMs, ino].join(' ');
  });
}

/** A site that answers `replies` in turn; an Error is a lost connection. */
function setup(replies: unknown[], change: Partial<SiteEnrolmentOptions> = {}, answer: string | null = 'yes') {
  const configDir = mkdtempSync(join(tmpdir(), 'cm-site-'));
  dirs.push(configDir);
  const key = generateNodeKey({ configDir });
  if (key.state !== 'present') throw new Error('test key');
  const lines: string[] = [];
  const calls: { url: string; init: RequestInit; shown: number }[] = [];
  const before = snapshot(configDir);
  const options: SiteEnrolmentOptions = {
    configDir, meshId: 'remote-prod', publicOrigin: ORIGIN, nodeId: key.nodeId, fingerprint: key.fingerprint,
    userId: SUBJECT, clientVersion: '1.0.0', out: (line) => { lines.push(line); }, sleepImpl: async () => {},
    ask: async (question) => { lines.push(question); return answer; },
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init: init!, shown: lines.length });
      const reply = replies.shift();
      if (reply instanceof Error) throw reply;
      if (reply instanceof Response) return reply;
      return Response.json(Object.hasOwn(reply as object, 'ceremonyRef') ? { fingerprint: key.fingerprint, ...reply as object } : reply);
    },
    ...change,
  };
  return { key, configDir, lines, calls, before, run: () => enrolOnSite(options) };
}
const pending = { status: 'pending', pollNonce: 'n1' };
const enrolled = { status: 'enrolled', pollNonce: 'n2', enrolmentRef: 'er_new-1', ...LEASE };

describe('enrolOnSite', () => {
  it('enrols the existing key after a typed yes, and changes no file', async () => {
    const { key, configDir, lines, calls, before, run } = setup([OPEN, pending, enrolled]);
    expect(await run()).toEqual({ status: 'enrolled', enrolmentRef: 'er_new-1', linkUntil: expect.any(String), settings: {
      H2A_REMOTE_ENDPOINT: 'wss://remote.sent-tech.ca/trunk/v1', H2A_REMOTE_MESH_ID: 'remote-prod',
      H2A_REMOTE_TENANT_ID: 'sentropic', H2A_REMOTE_ENROLMENT_REF: 'er_new-1',
    } });
    const asked = lines.findIndex((line) => line.startsWith('Type yes'));
    const shown = lines.slice(0, asked).join('\n');
    for (const value of [ORIGIN, 'remote-prod', 'sentropic', key.nodeId, key.fingerprint, 'see and control']) expect(shown).toContain(value);
    expect(calls.map(({ url }) => url)).toEqual(['open', 'poll', 'poll'].map((step) => `${ORIGIN}/enrolment/v1/ceremony/${step}`));
    expect(calls[0]!.shown).toBe(asked + 1);
    for (const { init } of calls) {
      expect(init.redirect).toBe('error');
      expect(init.headers).toEqual({ 'content-type': 'application/json' });
    }
    expect(parseCeremonyOpenRequest(JSON.parse(String(calls[0]!.init.body)))).toMatchObject({
      nodeId: key.nodeId, userId: SUBJECT, usages: ['sessions.observe', 'sessions.operate'], workspaceScope: 'personal',
    });
    expect(lines.join('\n')).toContain(`${ORIGIN}/enrolment/approve?ceremonyRef=cerem_1`);
    expect(lines.join('\n')).toContain('ABCD234567');
    expect(lines.join('\n')).not.toMatch(/PRIVATE KEY|0f0e0d0c/u);
    expect(snapshot(configDir)).toEqual(before);
  });

  it.each([null, '', 'y', 'YES', 'yes please'])('sends nothing when the answer is %j', async (answer) => {
    const { calls, run } = setup([], {}, answer);
    expect(await run()).toEqual({ status: 'cancelled' });
    expect(calls).toEqual([]);
  });

  it.each([
    [{ publicOrigin: 'https://preprod.remote.sent-tech.ca' }, 'site-mesh-mismatch'],
    [{ publicOrigin: 'http://remote.sent-tech.ca' }, 'site-mesh-mismatch'],
    [{ publicOrigin: `${ORIGIN}/` }, 'site-mesh-mismatch'],
    [{ meshId: 'constructor' }, 'site-mesh-mismatch'],
    [{ nodeId: 'other' }, 'node-id-differs'],
    [{ fingerprint: 'AAAA-AAAA-AAAA-AAAA' }, 'fingerprint-differs'],
    [{ userId: 'two words' }, 'subject-invalid'],
  ])('refuses %j before any question', async (change, code) => {
    const { calls, lines, run } = setup([], change);
    await expect(run()).rejects.toMatchObject({ code });
    expect([calls, lines]).toEqual([[], []]);
  });

  it('never creates a missing key and never moves an old one', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'cm-site-'));
    dirs.push(empty);
    await expect(setup([], { configDir: empty }).run()).rejects.toMatchObject({ code: 'node-key-missing' });
    expect(readdirSync(empty)).toEqual([]);
    const old = setup([]);
    const file = join(old.configDir, 'remote', 'node-key.json');
    writeFileSync(file, '{}');
    await expect(old.run()).rejects.toMatchObject({ code: 'node-key-not-migrated' });
    expect(readFileSync(file, 'utf8')).toBe('{}');
  });

  const refused = (reason: string) => ({ status: 'refused', reason });
  it.each([
    ['denied', [OPEN, pending, { status: 'denied', pollNonce: 'n2' }], { status: 'denied' }],
    ['expired', [OPEN, { status: 'expired', pollNonce: 'n1' }], { status: 'expired' }],
    ['forgotten', [OPEN, { status: 'unknown' }], refused('ceremony-unknown')],
    ['refused', [Response.json({ code: 'invalid-request' }, { status: 400 })], refused('enrolment-http-400:invalid-request')],
    ['refused without a safe code', [Response.json({ code: 'A secret' }, { status: 503 })], refused('enrolment-http-503')],
    ['unreachable at opening, sent once', [new Error('secret host')], refused('site-unreachable')],
    ['one lost poll', [OPEN, new Error('reset'), enrolled], expect.objectContaining({ status: 'enrolled' })],
    ['three lost polls', [OPEN, ...Array.from({ length: 3 }, () => new Error('reset'))], refused('site-unreachable')],
    ['another approval site', [{ ...OPEN, approvalUrl: 'https://other.example/' }], refused('ceremony-challenge-invalid')],
    ['another key', [{ ...OPEN, fingerprint: 'AAAA-AAAA-AAAA-AAAA' }], refused('ceremony-fingerprint-mismatch')],
    ['a reference unsafe in a shell', [OPEN, { ...enrolled, enrolmentRef: 'er_$(id)' }], refused('ceremony-reference-invalid')],
  ])('ends clearly: %s', async (_name, replies, result) => {
    const { key, configDir, lines, calls, before, run } = setup([...replies]);
    const outcome = await run();
    expect(outcome).toEqual(result);
    expect(calls).toHaveLength(replies.length);
    expect(snapshot(configDir)).toEqual(before);
    const secret = JSON.parse(readFileSync(join(configDir, 'remote', 'keyring', `${key.keyId}.json`), 'utf8')).privateKeyPem;
    expect(secret).toContain('PRIVATE KEY');
    for (const part of secret.split('\n').filter(Boolean)) expect(JSON.stringify([lines, outcome, calls])).not.toContain(part);
  });

  it('refuses a real redirect without following it', async () => {
    const paths: (string | undefined)[] = [];
    const server = createServer((request, response) => {
      paths.push(request.url);
      response.writeHead(307, { location: '/elsewhere' }).end();
    });
    await new Promise<void>((ready) => { server.listen(0, '127.0.0.1', ready); });
    try {
      const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const { run } = setup([], { fetchImpl: (url, init) => fetch(String(url).replace(ORIGIN, local), init) });
      expect(await run()).toEqual(refused('site-unreachable'));
      expect(paths).toEqual(['/enrolment/v1/ceremony/open']);
    } finally {
      server.close();
    }
  });

  it('ends as expired when its own ten minutes are over', async () => {
    const stop = new AbortController();
    const { run } = setup([OPEN, pending], { deadline: () => stop.signal, sleepImpl: async () => { stop.abort(); } });
    expect(await run()).toEqual({ status: 'expired' });
  });
});
