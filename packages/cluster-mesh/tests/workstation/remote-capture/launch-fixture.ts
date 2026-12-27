// SPDX-License-Identifier: Apache-2.0

import { once } from 'node:events';
import { mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, vi } from 'vitest';
import { createRemoteCapturePorts, launchRemoteCapture } from '../../../src/workstation/local/h2a/runtime/remote-agent/capture-launcher.js';
import { captureVersions, type CaptureTool, type MainCaptureSession, type RemoteCaptureContext } from '../../../src/workstation/local/h2a/runtime/remote-agent/launch-context.js';
import { launchKey, sha256 } from '../../../src/workstation/local/h2a/runtime/remote-agent/launch-install.js';
import { frame, readFrame } from '../../../src/workstation/local/h2a/runtime/remote-agent/launch-wire.js';

export const assets = fileURLToPath(new URL('../../../assets/remote-capture', import.meta.url));
export async function assetHashes(directory: string, prefix = '') {
  const entries: [string, string][] = [];
  for (const file of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
    const path = join(directory, file.name);
    const name = join(prefix, file.name);
    if (file.isDirectory()) entries.push(...await assetHashes(path, name));
    else entries.push([name, sha256(await readFile(path))]);
  }
  return entries;
}

export async function launchFixture(tool: CaptureTool,
  options?: Pick<RemoteCaptureContext, 'root' | 'target'> & { child: number }) {
  const directory = await mkdtemp('/tmp/cm-cap-');
  const executable = await realpath('/usr/bin/true');
  const uid = process.getuid!();
  const signal = new AbortController().signal;
  const launchRoot = options?.root ?? { sid: 'fixture', pid: process.pid, start: '10', uid, identity: 'fixture-root' };
  const target = options?.target ?? { ok: true as const, sid: launchRoot.sid, cliHost: tool, nativeId: 'pty', socketPath: '/fixture.sock',
    generation: 'host', incarnation: 'instance', pid: launchRoot.pid, startedAt: 20 };
  const root = { ...launchRoot, identity: JSON.stringify([target.sid, target.generation, target.incarnation, 'share']) };
  const child = options?.child ?? 91523;
  let release!: (value: { code: number | null; signal: NodeJS.Signals | null }) => void;
  const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => { release = resolve; });
  const socket = join(directory, launchKey(target), 'w');
  const state = {
    peer: process.pid, uid, revision: null as string | null, producer: true, reader: true,
    main: null as MainCaptureSession | null,
  };
  const activation = {
    executable: { path: executable, version: captureVersions[tool], digest: sha256(await readFile(executable)) },
    assetDigest: sha256(JSON.stringify(await assetHashes(assets))),
    node: '/usr/bin/node', provenance: 'fixture' as const,
    overlay: vi.fn(async (_overlay: { directory: string; entry: string; hookConfig?: string }) => ({})),
    observe: vi.fn(async (_pid: number, _signal: AbortSignal) => state.main),
    producer: vi.fn(async (pid: number, _child: number, _entry: string, _signal: AbortSignal) =>
      pid === child && state.producer),
    get: vi.fn(async () => Response.json({ fixture: true })),
  };
  let lock: Promise<unknown> = Promise.resolve();
  const spawn = vi.fn<NonNullable<RemoteCaptureContext['spawn']>>(() => ({ pid: child, done }));
  const context: RemoteCaptureContext = {
    directory, root: launchRoot, target, assets, cwd: directory, env: { HOME: '/fixture-home', PATH: '/fixture-bin' },
    peerCredentials: () => ({ uid: state.uid, pid: state.peer, gid: uid }),
    targetForRoot: async request => request.sid === target.sid ? target : null,
    authorize: async () => state.revision,
    authorizeReader: async peer => peer.pid === process.pid && state.reader,
    withLock(_key, operation) {
      const next = lock.then(operation);
      lock = next.catch(() => {});
      return next;
    },
    activation: async () => activation,
    spawn,
  };
  const ports = createRemoteCapturePorts(context);
  let running: ReturnType<typeof launchRemoteCapture> | undefined;
  async function start(args: readonly string[] = []) {
    running = launchRemoteCapture(context, [tool, '--', ...args]);
    void running.catch(() => {});
    await expect.poll(() => spawn.mock.calls.length).toBe(1);
  }

  async function witness(event: object, options: {
    peer?: number; duplicate?: boolean; stale?: boolean; disconnect?: Promise<unknown>;
  } = {}) {
    state.peer = options.peer ?? child;
    const client = createConnection({ path: socket });
    try {
      const closed = once(client, 'close');
      const hello = await readFrame(client) as object;
      const data = frame({ ...hello, ...(options.stale ? { challenge: 'stale' } : {}), tool, witness: event, pid: child });
      client.write(options.duplicate ? data + data : data);
      client.resume();
      if (options.disconnect) {
        await options.disconnect;
        client.destroy();
      }
      await closed;
    } finally { client.destroy(); state.peer = process.pid; }
  }

  return {
    activation, child, context, directory, root, target, ports, start, witness, state, signal, spawn,
    selection: () => ports.readRemoteCaptureSelection(root, signal),
    release,
    async exit(code = 0) { release({ code, signal: null }); return await running; },
    async dispose() {
      release({ code: 0, signal: null });
      await running?.catch(() => {});
      await rm(directory, { recursive: true, force: true });
    },
  };
}
