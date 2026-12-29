import { spawn, type ChildProcess } from 'node:child_process';
import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { identityKeyPaths } from '../../src/workstation/local/h2a/runtime/identity/live.js';
import { inboxDir } from '../../src/workstation/local/h2a/runtime/local-files/paths.js';
import { createLocalStore } from '../../src/workstation/local/h2a/runtime/local-files/store.js';
import { FOLLOW_END_MESSAGES } from '../../src/workstation/pages-follow/command.js';
import { childNodeArgs, startPagesFollowServer, type FollowTestServer } from './fixtures/pages-follow-tls.js';

// The real question, without injection: a child process (so Node reads
// NODE_EXTRA_CA_CERTS at startup) asks a local HTTPS server with an invented
// certificate, and the server answers are scripted per test.
const ARTIFACT = '0f9b6c1e-2d3a-4b5c-8d6e-7f8091a2b3c4';
const ASK_INSTANCE = 'claude:pages-fixture:0123456789ab';
const LATEST = 1798459200000;
let server: FollowTestServer | undefined;

async function runChild(args: readonly string[]) {
  const fixture = fileURLToPath(new URL('./fixtures/pages-follow-real-child.mjs', import.meta.url));
  const startedAt = Date.now();
  const child: ChildProcess = spawn(process.execPath, [...childNodeArgs(), fixture, ...args], {
    env: { HOME: '/nonexistent', PATH: process.env.PATH, NODE_EXTRA_CA_CERTS: server!.certPath },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stdout = '';
  let stderr = '';
  child.stdout!.setEncoding('utf8').on('data', (data: string) => { stdout += data; });
  child.stderr!.setEncoding('utf8').on('data', (data: string) => { stderr += data; });
  const killer = setTimeout(() => child.kill('SIGKILL'), 20_000);
  try {
    const [code, signal] = await once(child, 'close') as [number | null, string | null];
    return { code, signal, stdout, stderr, elapsed: Date.now() - startedAt };
  } finally { clearTimeout(killer); }
}

function answerOf(stdout: string): Record<string, unknown> {
  const line = stdout.split('\n').find((entry) => entry.startsWith('ANSWER '));
  if (!line) throw new Error(`no ANSWER line in child output: ${stdout}`);
  return JSON.parse(line.slice('ANSWER '.length)) as Record<string, unknown>;
}

const roots: string[] = [];
afterEach(async () => {
  await server?.close(); server = undefined;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('the real follow question against a local HTTPS server', () => {
  it('gets an ok answer and sends the five headers once, signed, with the fixed user-agent', async () => {
    server = await startPagesFollowServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(`{"state":"on","waiting":0,"latest":0,"stored":${LATEST}}`);
    });
    const result = await runChild(['ask', server.origin, '10000']);
    expect(result).toMatchObject({ code: 0, signal: null });
    expect(answerOf(result.stdout)).toEqual({ kind: 'ok', state: 'on', waiting: 0, latest: 0, stored: LATEST });
    expect(server.requests).toHaveLength(1);
    const [request] = server.requests;
    expect(request!.method).toBe('GET');
    expect(request!.url).toBe(`/api/follow/${ARTIFACT}`);
    const headers = request!.headers;
    expect(headers['x-pages-follow-instance']).toBe(ASK_INSTANCE);
    expect(headers['user-agent']).toBe('sentropic-pages-follow');
    expect(headers['connection']).toBe('close');
    expect(Object.keys(headers).filter((name) => name === 'x-pages-follow-key')).toHaveLength(1);
    const key = String(headers['x-pages-follow-key']);
    const time = String(headers['x-pages-follow-time']);
    const stored = String(headers['x-pages-follow-stored']);
    const signature = String(headers['x-pages-follow-signature']);
    expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(time).toMatch(/^[1-9][0-9]{12}$/);
    expect(stored).toBe('0');
    expect(signature).toMatch(/^[A-Za-z0-9_-]{86}$/);
    const text = ['pages-follow-v1', 'GET', server.origin, ARTIFACT, ASK_INSTANCE, key, time, stored].join('\n');
    const publicKey = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: key }, format: 'jwk' });
    expect(verify(null, Buffer.from(text, 'utf8'), publicKey, Buffer.from(signature, 'base64url'))).toBe(true);
  }, 20_000);

  it('gives up a question that drips one byte at a time after its limit', async () => {
    server = await startPagesFollowServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      const drip = setInterval(() => { response.write('x'); }, 150);
      response.on('close', () => clearInterval(drip));
    });
    const result = await runChild(['ask', server.origin, '600']);
    expect(result.code).toBe(0);
    expect(answerOf(result.stdout)).toEqual({ kind: 'passing' });
    expect(result.elapsed).toBeLessThan(5_000);
  }, 20_000);

  it('sorts a body above 1 KB as a passing failure', async () => {
    server = await startPagesFollowServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('x'.repeat(2_048));
    });
    const result = await runChild(['ask', server.origin, '10000']);
    expect(result.code).toBe(0);
    expect(answerOf(result.stdout)).toEqual({ kind: 'passing' });
  }, 20_000);

  it('never follows a redirect: a 302 is a wrong site', async () => {
    server = await startPagesFollowServer((_request, response) => {
      response.writeHead(302, { location: '/elsewhere' });
      response.end();
    });
    const result = await runChild(['ask', server.origin, '10000']);
    expect(result.code).toBe(0);
    expect(answerOf(result.stdout)).toEqual({ kind: 'wrong_site' });
    expect(server.requests).toHaveLength(1);
  }, 20_000);
});

const STORE_INSTANCE = 'claude:pages-demo:0123456789ab';

/** A temporary h2a store with one registered instance and its key files, as the start checks read them. */
function makeStore() {
  const root = mkdtempSync(join(existsSync('/dev/shm') ? '/dev/shm' : tmpdir(), 'pages-follow-real-'));
  roots.push(root);
  const store = createLocalStore({ root });
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  store.registerInstance({
    id: STORE_INSTANCE, instance: STORE_INSTANCE,
    agentUuid: '11111111-1111-4111-8111-111111111111', roles: ['AGENTS'], scopes: ['scope:default'],
    capabilities: [], endpoints: [], acceptedPolicies: [], createdAt: new Date().toISOString(),
    publicKeys: [publicKey.export({ type: 'spki', format: 'pem' }).toString()]
  } as never);
  const paths = identityKeyPaths(root, STORE_INSTANCE);
  mkdirSync(join(root, 'keys'), { recursive: true });
  writeFileSync(paths.privateKeyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), { mode: 0o600 });
  writeFileSync(paths.publicKeyPath, publicKey.export({ type: 'spki', format: 'pem' }).toString(), { mode: 0o600 });
  const inboxFiles = () => {
    const dir = inboxDir(store.paths, STORE_INSTANCE);
    return existsSync(dir) ? readdirSync(dir) : [];
  };
  return { root, inboxFiles };
}

describe('the real command on a temporary store', () => {
  it('writes the notice, asks the receipt at once, then ends with the receipt sentence', async () => {
    const { root, inboxFiles } = makeStore();
    let count = 0;
    server = await startPagesFollowServer((_request, response) => {
      count++;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(count === 1
        ? `{"state":"on","waiting":1,"latest":${LATEST},"stored":0}`
        : `{"state":"on","waiting":1,"latest":${LATEST},"stored":${LATEST}}`);
    });
    const result = await runChild(['follow', server.origin, root, STORE_INSTANCE, '1']);
    expect(result).toMatchObject({ code: 0, signal: null });
    expect(result.stdout).toContain('Pages: 1 comment of the page owner waits for an answer');
    expect(result.stdout).toContain('pages follow: the notice is written and Pages confirmed it: start the same command again.');
    expect(inboxFiles()).toHaveLength(1);
    expect(server.requests.map((request) => request.headers['x-pages-follow-stored'])).toEqual(['0', String(LATEST)]);
  }, 20_000);

  it('ends with code 1 and the ended sentence when the receipt is follow_unknown', async () => {
    const { root, inboxFiles } = makeStore();
    let count = 0;
    server = await startPagesFollowServer((_request, response) => {
      count++;
      if (count === 1) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(`{"state":"on","waiting":1,"latest":${LATEST},"stored":0}`);
      } else {
        response.writeHead(404, { 'content-type': 'application/json' });
        response.end('{"code":"follow_unknown"}');
      }
    });
    const result = await runChild(['follow', server.origin, root, STORE_INSTANCE, '0']);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      'this follow has ended, or another session took it: ask the owner before following again');
    expect(inboxFiles()).toHaveLength(1);
    expect(server.requests.map((request) => request.headers['x-pages-follow-stored'])).toEqual(['0', String(LATEST)]);
  }, 20_000);

  it('ends with code 1 on a wrong site at the first question and never prints the key', async () => {
    const { root, inboxFiles } = makeStore();
    server = await startPagesFollowServer((_request, response) => {
      response.writeHead(302, { location: '/elsewhere' });
      response.end();
    });
    const result = await runChild(['follow', server.origin, root, STORE_INSTANCE, '1']);
    expect(result.code).toBe(1);
    expect(`${result.stdout}\n${result.stderr}`).toContain('this site does not answer as a Pages follow address');
    expect(result.stdout).not.toContain('Public key:');
    expect(inboxFiles()).toEqual([]);
  }, 20_000);
});

describe('the end sentences', () => {
  it('has one fixed sentence for every ending, with the two designer sentences in them', () => {
    const reasons = [
      'bad-time', 'bad_signature', 'ended', 'invalid_request', 'lifetime', 'no-answer', 'receipt',
      'receipt-failed', 'receipt-refused', 'start-failed', 'stopped', 'write-failed', 'wrong_site'
    ];
    expect(Object.keys(FOLLOW_END_MESSAGES).sort()).toEqual([...reasons].sort());
    for (const sentence of Object.values(FOLLOW_END_MESSAGES)) {
      expect(sentence.startsWith('pages follow: ')).toBe(true);
      expect(sentence.endsWith('.')).toBe(true);
    }
    expect(FOLLOW_END_MESSAGES.ended).toContain(
      'this follow has ended, or another session took it: ask the owner before following again');
    expect(FOLLOW_END_MESSAGES.lifetime).toContain('start the same command again');
  });
});
