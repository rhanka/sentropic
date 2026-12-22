/**
 * P14-1 (REVIEW-1311-p14): the lazy shim bridge memoises the Track
 * read-tool names on its first `track_*` read. A read arriving
 * before `registerTrackMcp` froze that memo EMPTY, and the guard in
 * `localRead` then refused every later read entry to the handler
 * where the rebuild-while-empty lives — Track reads were never
 * answered locally for the bridge's life. The guard now treats an
 * empty memo as unknown (`trackReadNames?.size`), so the next read
 * re-enters and rebuilds; each request still gets one local
 * attempt, so its own fallback dispatch reaches central instead of
 * re-entering while the memo is empty.
 *
 * Both cases drive the real lazy bridge over in-memory stdio with
 * the central marker pointed at a missing fixture file (a read the
 * bridge cannot answer locally fails `central_unavailable` without
 * any network or real installation state): read-before-registration
 * then read-after-registration must heal, and the production order
 * (Track registered before the bridge) answers locally at once. An
 * unknown `track_*` name must still fall through to central once
 * the memo is populated.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import {
  registerTrackMcp,
  resetInjectionsForTesting,
} from '../../src/workstation/local/h2a/inject-ports.js';
import { bridgeCentralMcpStdio } from '../../src/workstation/local/h2a/runtime/handover/shim-bridge.js';

const here = dirname(fileURLToPath(import.meta.url));
const packageTmp = join(here, '..', '..', 'tmp');
mkdirSync(packageTmp, { recursive: true });
const scratch = mkdtempSync(join(packageTmp, 'shim-bridge-track-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => resetInjectionsForTesting());

const READ_NAME = 'track_fixture_read';
const LOCAL_TEXT = 'local-fixture-answer';

function registerFixtureTrack(): void {
  registerTrackMcp({
    descriptors: [{ name: READ_NAME, description: 'fixture read', inputSchema: { type: 'object' } }],
    callTool: () => ({ text: LOCAL_TEXT }),
  });
}

type RpcMessage = {
  id?: number | string | null;
  result?: { content?: { type: string; text: string }[] };
  error?: { message?: string; data?: { code?: string } };
};

function startBridge() {
  const dir = mkdtempSync(join(scratch, 'bridge-'));
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const received: RpcMessage[] = [];
  let buffer = '';
  stdout.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    let newline: number;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line.trim()) received.push(JSON.parse(line) as RpcMessage);
    }
  });
  const abort = new AbortController();
  // The marker directory is never created: central discovery fails
  // locally (ENOENT) and no real central, HOME or XDG state is read.
  const done = bridgeCentralMcpStdio({
    stdin,
    stdout,
    stderr: { write: () => true },
    signal: abort.signal,
    env: { H2A_MCP_AUTHORITY: join(dir, 'absent-runtime', 'marker.json') },
    attachment: { id: 'fixture-attachment', lazy: true, root: dir },
    workspaceRoot: dir,
  } as never);
  const send = (message: Record<string, unknown>) => {
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  };
  const waitFor = async (id: number): Promise<RpcMessage> => {
    const deadline = Date.now() + 15_000;
    for (;;) {
      const found = received.find((m) => m.id === id);
      if (found) return found;
      if (Date.now() > deadline) throw new Error(`no bridge answer for id ${id}: ${JSON.stringify(received)}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  const initialize = async () => {
    send({
      id: 0,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } },
    });
    const reply = await waitFor(0);
    expect(reply.error, JSON.stringify(reply)).toBeUndefined();
  };
  const trackRead = (id: number, name: string = READ_NAME) => {
    send({ id, method: 'tools/call', params: { name, arguments: {} } });
    return waitFor(id);
  };
  const stop = async () => {
    abort.abort();
    await done;
  };
  return { initialize, trackRead, stop };
}

function answerCode(message: RpcMessage): string | undefined {
  return message.error?.data?.code ?? message.error?.message;
}

describe('lazy shim bridge Track reads (P14-1)', () => {
  it('a read before Track registration heals on the next read after registration', async () => {
    const bridge = startBridge();
    try {
      await bridge.initialize();
      // First read: no Track registration yet. The handler memoises
      // the empty descriptor set and this read falls to central.
      const before = await bridge.trackRead(1);
      expect(answerCode(before), JSON.stringify(before)).toBe('central_unavailable');
      registerFixtureTrack();
      // Second read: the empty memo must not block re-entry — the
      // rebuild sees the registered descriptors and answers locally.
      const after = await bridge.trackRead(2);
      expect(after.error, JSON.stringify(after)).toBeUndefined();
      expect(after.result?.content?.[0]?.text).toBe(LOCAL_TEXT);
      // A populated memo still refuses unknown Track names locally.
      const unknown = await bridge.trackRead(3, 'track_unknown_fixture');
      expect(answerCode(unknown), JSON.stringify(unknown)).toBe('central_unavailable');
    } finally {
      await bridge.stop();
    }
  }, 30_000);

  it('Track registered before the bridge answers the first read locally', async () => {
    registerFixtureTrack();
    const bridge = startBridge();
    try {
      await bridge.initialize();
      const first = await bridge.trackRead(1);
      expect(first.error, JSON.stringify(first)).toBeUndefined();
      expect(first.result?.content?.[0]?.text).toBe(LOCAL_TEXT);
    } finally {
      await bridge.stop();
    }
  }, 30_000);
});
