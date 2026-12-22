/**
 * P14-1 (REVIEW-1311-p14): the lazy shim bridge memoises the Track
 * read-tool names on its first `track_*` read. A read arriving
 * before `registerTrackMcp` memoised an EMPTY set, and the guard in
 * `localRead` then refused re-entry to the handler where the
 * rebuild-while-empty lives, so a late registration stayed ignored
 * even while the bridge was still in its lazy state. The guard now
 * treats an empty memo as unknown (`trackReadNames?.size`), so a
 * later read re-enters and rebuilds while the first central
 * connection is still pending; each request still gets one local
 * attempt, so its own fallback dispatch reaches central instead of
 * re-entering while the memo is empty. Once the bridge has tried
 * to connect it has left the lazy state and Track reads go to
 * central, as in h2a; this spec does not claim a heal there.
 *
 * Both cases drive the real lazy bridge over in-memory stdio with
 * the central marker pointed at a missing fixture file (a read the
 * bridge cannot answer locally fails `central_unavailable` without
 * any network or real installation state). The first case holds
 * the first central connection pending (a gated `ensure`), reads
 * once before Track registration, then registers Track and reads
 * again while that connection is still pending. The production
 * order (Track registered before the bridge) answers locally at
 * once. An unknown `track_*` name must still fall through to
 * central once the memo is populated.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import {
  hostPathsFromPackageRoot,
  registerHostPaths,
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
  result?: {
    content?: { type: string; text: string }[];
    serverInfo?: { name?: string; version?: string };
  };
  error?: { message?: string; data?: { code?: string } };
};

function startBridge(options?: { ensure?: () => Promise<unknown> }) {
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
    ensure: options?.ensure,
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
  return { initialize, trackRead, stop, send, waitFor, received };
}

function answerCode(message: RpcMessage): string | undefined {
  return message.error?.data?.code ?? message.error?.message;
}

describe('lazy shim bridge Track reads (P14-1)', () => {
  it('a late Track registration answers locally while the first central connection is still pending', async () => {
    let failEnsure!: (error: Error) => void;
    let ensureCalled!: () => void;
    const called = new Promise<void>((resolve) => { ensureCalled = resolve; });
    const gate = new Promise<never>((_, reject) => { failEnsure = reject; });
    gate.catch(() => {});
    const bridge = startBridge({ ensure: () => { ensureCalled(); return gate; } });
    const call = (id: number, name: string) =>
      bridge.send({ id, method: 'tools/call', params: { name, arguments: {} } });
    try {
      await bridge.initialize();
      call(1, READ_NAME);
      await called;                 // read 1 reached central; the state is still LAZY
      registerFixtureTrack();
      call(2, READ_NAME);
      const after = await bridge.waitFor(2);
      expect(after.result?.content?.[0]?.text).toBe(LOCAL_TEXT);
      call(3, 'track_unknown_fixture');
      failEnsure(new Error('fixture central down'));
      expect(answerCode(await bridge.waitFor(1))).toBe('central_unavailable');
      expect(answerCode(await bridge.waitFor(3))).toBe('central_unavailable');
      for (const id of [1, 2, 3]) expect(bridge.received.filter((m) => m.id === id)).toHaveLength(1);
    } finally {
      failEnsure(new Error('fixture stop'));   // stop() waits for pending work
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

  // C1: the initialize handshake (`serverInfo.version`, and the
  // `x-h2a-bridge-version` header from the same `shimBuildInfo()`
  // value) carries the injected host's version, never a copy compiled
  // into this package.
  it('serverInfo carries the injected host version (C1)', async () => {
    const hostRoot = mkdtempSync(join(scratch, 'host-'));
    mkdirSync(join(hostRoot, 'registry'), { recursive: true });
    writeFileSync(join(hostRoot, 'package.json'), JSON.stringify({ name: '@sentropic/h2a', version: '9.9.9-c1-fixture' }));
    writeFileSync(join(hostRoot, 'registry', 'entries.v1.json'), JSON.stringify({ format: 'sentropic.registry-package/v1', entries: [] }));
    registerHostPaths(hostPathsFromPackageRoot(hostRoot));
    const bridge = startBridge();
    try {
      bridge.send({
        id: 0,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } },
      });
      const reply = await bridge.waitFor(0);
      expect(reply.error, JSON.stringify(reply)).toBeUndefined();
      expect(reply.result?.serverInfo?.version).toBe('9.9.9-c1-fixture');
    } finally {
      await bridge.stop();
    }
  }, 30_000);

  // E1: without a readable host version, `initialize` still answers with
  // the mandatory `serverInfo.version`, set to `unknown`.
  it('serverInfo carries version unknown when the host version is unreadable (E1)', async () => {
    const bridge = startBridge();
    try {
      bridge.send({
        id: 0,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } },
      });
      const reply = await bridge.waitFor(0);
      expect(reply.error, JSON.stringify(reply)).toBeUndefined();
      expect(reply.result?.serverInfo).toEqual({ name: '@sentropic/h2a', version: 'unknown' });
    } finally {
      await bridge.stop();
    }
  }, 30_000);
});
