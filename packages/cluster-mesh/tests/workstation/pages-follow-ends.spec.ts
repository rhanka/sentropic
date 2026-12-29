import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { childNodeArgs, startPagesFollowServer, type FollowTestServer } from './fixtures/pages-follow-tls.js';

// Each case runs the real loop in a child process: it must end by itself,
// with no handle left open, or the parent has to kill it (and the test fails).
const running: Array<{ child: ChildProcess; closed: Promise<unknown> }> = [];
let scratch = '';

async function childExit(mode: string, sendSignal?: NodeJS.Signals, server?: FollowTestServer) {
  scratch = mkdtempSync(join(tmpdir(), 'pages-follow-ends-'));
  const fixture = fileURLToPath(new URL('./fixtures/pages-follow-child.mjs', import.meta.url));
  const child = spawn(process.execPath, [...childNodeArgs(), fixture, mode, ...(server ? [server.origin] : [])], {
    env: { HOME: scratch, PATH: process.env.PATH, ...(server ? { NODE_EXTRA_CA_CERTS: server.certPath } : {}) },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const closed = once(child, 'close') as Promise<[number | null, NodeJS.Signals | null]>;
  running.push({ child, closed });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (data: string) => { stderr += data; });
  let sentAt = 0;
  if (sendSignal) {
    child.stdout.setEncoding('utf8').on('data', (data: string) => {
      if (!sentAt && data.includes('ready')) { sentAt = Date.now(); child.kill(sendSignal); }
    });
  }
  const killer = setTimeout(() => child.kill('SIGKILL'), 8_000);
  try {
    const [code, signal] = await closed;
    return { code, signal, stderr, elapsed: sentAt ? Date.now() - sentAt : 0 };
  } finally { clearTimeout(killer); }
}

afterEach(async () => {
  for (const { child } of running) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  await Promise.allSettled(running.map(({ closed }) => closed));
  running.length = 0;
  if (scratch) rmSync(scratch, { recursive: true, force: true });
  scratch = '';
});

describe('the follow command really ends', () => {
  it('ends by itself after --once, with no signal', async () => {
    const result = await childExit('once');
    expect(result).toMatchObject({ code: 0, signal: null });
  }, 10_000);

  it('ends by itself at the lifetime limit', async () => {
    const result = await childExit('limit');
    expect(result).toMatchObject({ code: 0, signal: null });
  }, 10_000);

  it('ends within 2 s of SIGTERM during the wait between questions', async () => {
    const result = await childExit('wait', 'SIGTERM');
    expect(result.code).toBe(0);
    expect(result.elapsed).toBeLessThan(2_000);
  }, 10_000);

  it('ends within 2 s of SIGTERM during a real question', async () => {
    const hanging = await startPagesFollowServer(() => { /* never answers: the question stays in flight */ });
    try {
      const result = await childExit('question', 'SIGTERM', hanging);
      expect(result.code).toBe(0);
      expect(result.elapsed).toBeLessThan(2_000);
    } finally { await hanging.close(); }
  }, 10_000);
});
