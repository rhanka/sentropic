import { spawn, type ChildProcess } from 'node:child_process';
import { createPublicKey, verify } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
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

afterEach(async () => { await server?.close(); server = undefined; });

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
    const key = headers['x-pages-follow-key']!;
    const time = headers['x-pages-follow-time']!;
    const stored = headers['x-pages-follow-stored']!;
    const signature = headers['x-pages-follow-signature']!;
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
