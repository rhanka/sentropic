// SPDX-License-Identifier: Apache-2.0
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { access, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, expect, it } from 'vitest';
import ts from 'typescript';
import { createGatewayControlClient } from '@sentropic/llm-gateway/node/control-client';

const packageRoot = fileURLToPath(new URL('../../../../', import.meta.url));
const modelsDir = 'workstation/agent-terminal/models';
let runtime: string;
let gatewayModule: string;
let serviceEntry: string;

beforeAll(async () => {
  runtime = await mkdtemp(join(tmpdir(), 'stp-runtime-'));
  const source = join(packageRoot, 'src');
  const config = ts.readConfigFile(join(packageRoot, 'tsconfig.json'), ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, packageRoot);
  ts.createProgram(['gateway.ts', 'service-child.ts'].map((entry) => join(source, modelsDir, entry)), {
    ...parsed.options, rootDir: source, outDir: runtime, declaration: false, declarationMap: false,
    sourceMap: false, noEmit: false, noEmitOnError: false,
  }).emit();
  await writeFile(join(runtime, 'package.json'), '{"type":"module"}');
  const modules = join(runtime, 'node_modules', '@sentropic');
  await mkdir(modules, { recursive: true });
  for (const name of ['llm-gateway', 'llm-mesh', 'engram-live']) {
    const dependency = ['.', '../..'].map((root) => join(packageRoot, root, 'node_modules', '@sentropic', name))
      .find((path) => existsSync(path));
    if (!dependency) throw new Error(`Missing process-test dependency: @sentropic/${name}`);
    await symlink(dependency, join(modules, name), 'dir');
  }
  serviceEntry = join(runtime, modelsDir, 'service-child.js');
  gatewayModule = pathToFileURL(join(runtime, modelsDir, 'gateway.js')).href;
  if (!existsSync(serviceEntry)) throw new Error('The stp service child was not emitted');
  // Exercise the emitted service once so startup exceptions are visible before
  // lifecycle tests launch the detached CLI, which suppresses child stderr.
  const stateDir = await mkdtemp(join(runtime, 'startup-'));
  const serviceModule = pathToFileURL(join(runtime, modelsDir, 'service.js')).href;
  const probe = spawn(process.execPath, ['--input-type=module', '-e', `
    import { startStpModelService } from ${JSON.stringify(serviceModule)};
    const host = await startStpModelService(${JSON.stringify(stateDir)});
    await host.stop();
  `], { env: {}, stdio: ['ignore', 'ignore', 'inherit'] });
  const [code, signal] = await once(probe, 'exit');
  expect([code, signal], 'The emitted stp service must start and stop').toEqual([0, null]);
}, 25_000);

afterAll(async () => {
  if (runtime) await rm(runtime, { recursive: true, force: true });
});

const idleMs = 300;
const OWNER = 'stp-local';

async function fixture() {
  const base = await mkdtemp(join(tmpdir(), 'stp-lifecycle-'));
  const folder = join(base, 'work'), stateDir = join(base, 'state'), directory = join(stateDir, 'model-service');
  await mkdir(folder);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const endpointFile = join(directory, 'endpoint'), lock = join(directory, '.host-lock');
  const children: { process: ChildProcess; exited: Promise<unknown[]> }[] = [];
  function start(args: string[], ipc = false) {
    const child = spawn(process.execPath, args, { env: {}, detached: true,
      stdio: ipc ? ['ignore', 'ignore', 'inherit', 'ipc'] : ['ignore', 'ignore', 'inherit'] });
    const exited = once(child, 'exit');
    // Keep the error observable even when setup fails before the test awaits exit.
    void exited.catch(() => {});
    const entry = { process: child, exited };
    children.push(entry);
    return entry;
  }
  const client = () => start(['--input-type=module', '-e', `
    import { createGateway } from ${JSON.stringify(gatewayModule)};
    const gateway = createGateway(${JSON.stringify({ folder, stateDir, idleMs })});
    await gateway.accounts();
    process.send(await import('node:fs/promises').then(fs => fs.readFile(${JSON.stringify(endpointFile)}, 'utf8')));
    process.on('message', async (command) => {
      if (command === 'stop') { await gateway.stop(); process.disconnect(); return; }
      if (command === 'key') await gateway.importKey('synthetic-key');
      if (command === 'session') { process.send(await gateway.ensure()); return; }
      if (command === 'near-expiry') {
        const now = Date.now;
        Date.now = () => now() + 280_000;
        try { process.send(await gateway.ensure()); } finally { Date.now = now; }
        return;
      }
      process.send(await gateway.accounts());
    });
  `], true);
  const service = (preload?: string) => start([
    ...(preload ? ['--import', 'data:text/javascript,' + encodeURIComponent(preload)] : []),
    serviceEntry, directory, String(idleMs),
  ]);
  return {
    directory, endpointFile, lock, client, service,
    control: createGatewayControlClient({ controlSocket: join(directory, 'control.sock') }),
    async clean() {
      try {
        for (const child of children) {
          if (child.process.exitCode === null && child.process.signalCode === null) child.process.kill('SIGKILL');
        }
        await Promise.allSettled(children.map((child) => child.exited));
        // Any service launched by a client sees its lease disappear and exits by itself.
        await expect.poll(() => access(lock).then(() => true, () => false), { timeout: 8_000 }).toBe(false);
      } finally { await rm(base, { recursive: true, force: true }); }
    },
  };
}

const ready = (child: ChildProcess) => Promise.race([
  once(child, 'message').then(([endpoint]) => endpoint as string),
  once(child, 'exit').then(() => { throw new Error('stp client exited before attaching'); }),
]);

async function send<T>(child: ChildProcess, message: string): Promise<T> {
  const reply = once(child, 'message');
  child.send(message);
  return (await reply)[0] as T;
}

it('keeps a detached service after the first client exits, Ctrl-C and a client crash', async () => {
  const f = await fixture();
  try {
    const launcher = f.client();
    const endpoint = await ready(launcher.process);
    const follower = f.client();
    expect(await ready(follower.process)).toBe(endpoint);
    await send(follower.process, 'key');
    const first = await send<{ token: string }>(launcher.process, 'session');
    const second = await send<{ token: string }>(follower.process, 'session');
    expect(first.token).not.toBe(second.token);
    launcher.process.send('stop');
    expect(await launcher.exited).toEqual([0, null]);
    expect(await f.control.listSessions({ ownerScopeRef: OWNER })).toEqual([
      expect.objectContaining({ revoked: false }),
    ]);
    expect((await fetch(`${endpoint}/v1/models`, { headers: { 'x-api-key': first.token } })).ok).toBe(false);
    await delay(2 * idleMs);
    expect((await fetch(`${endpoint}/v1/models`, { headers: { 'x-api-key': second.token } })).ok).toBe(true);

    const interrupted = f.client();
    expect(await ready(interrupted.process)).toBe(endpoint);
    process.kill(-interrupted.process.pid!, 'SIGINT'); // Ctrl-C targets the client's terminal process group.
    expect(await interrupted.exited).toEqual([null, 'SIGINT']);
    const crashed = f.client();
    expect(await ready(crashed.process)).toBe(endpoint);
    await send(crashed.process, 'session');
    crashed.process.kill('SIGKILL');
    expect(await crashed.exited).toEqual([null, 'SIGKILL']);
    for (const session of await f.control.listSessions({ ownerScopeRef: OWNER })) {
      expect(Date.parse(session.expiresAt) - Date.now()).toBeLessThanOrEqual(5 * 60_000);
    }
    expect(await send(follower.process, 'accounts')).toMatchObject([{ providerId: 'mistral-key' }]);
    const lock = JSON.parse(await readFile(f.lock, 'utf8')) as { pid: number };
    const stat = await readFile(`/proc/${lock.pid}/stat`, 'utf8');
    expect(Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[3])).toBe(lock.pid);
    for (const name of ['', 'keyring', 'keyring/.key', 'endpoint', 'control.sock', 'control.sock.auth', 'gateway-state.enc', '.host-lock']) {
      const info = await lstat(join(f.directory, name));
      expect(info.uid).toBe(process.getuid?.());
      expect(info.mode & 0o7777).toBe(name === '' || name === 'keyring' ? 0o700 : 0o600);
    }
    follower.process.send('stop');
    expect(await follower.exited).toEqual([0, null]);
    await expect.poll(() => access(f.lock).then(() => true, () => false)).toBe(false);
    for (const name of ['endpoint', 'control.sock', 'control.sock.auth']) {
      await expect(access(join(f.directory, name))).rejects.toMatchObject({ code: 'ENOENT' });
    }
  } finally { await f.clean(); }
}, 25_000);

it('attaches simultaneous cold starts to a single writer', async () => {
  const f = await fixture();
  try {
    const a = f.client(), b = f.client();
    const endpoints = await Promise.all([ready(a.process), ready(b.process)]);
    expect(endpoints[0]).toBe(endpoints[1]);
    expect(await readFile(f.endpointFile, 'utf8')).toBe(endpoints[0]);
  } finally { await f.clean(); }
}, 25_000);

it('ignores an unreadable client lease while counting a live client', async () => {
  const f = await fixture();
  const service = f.service(`
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      const read = fs.readFileSync;
      fs.readFileSync = (path, ...args) => {
        if (path === '/proc/42424242/stat') throw Object.assign(new Error('hidden PID'), { code: 'EACCES' });
        return read(path, ...args);
      };
      syncBuiltinESMExports();
  `);
  try {
    const boot = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
    const staleLease = join(f.directory, `.client.${boot}.42424242.1.0000`);
    await writeFile(staleLease, '', { mode: 0o600 });
    await expect.poll(() => access(f.endpointFile).then(() => true, () => false)).toBe(true);
    const client = f.client();
    const endpoint = await ready(client.process);
    await delay(2 * idleMs);
    expect(await readFile(f.endpointFile, 'utf8')).toBe(endpoint);
    client.process.send('stop');
    await client.exited;
    await expect.poll(() => service.process.exitCode, { timeout: 2_000 }).toBe(0);
  } finally {
    if (service.process.exitCode === null) service.process.kill('SIGTERM');
    await service.exited;
    await f.clean();
  }
}, 25_000);

it('attaches to a replacement when a client arrives during shutdown', async () => {
  const f = await fixture();
  try {
    const draining = join(f.directory, 'test-draining'), release = join(f.directory, 'test-release');
    const service = f.service(`
      import fs from 'node:fs/promises';
      import { syncBuiltinESMExports } from 'node:module';
      import { setTimeout as delay } from 'node:timers/promises';
      const rm = fs.rm;
      fs.rm = async (path, ...args) => {
        if (path === ${JSON.stringify(f.endpointFile)}) {
          await fs.writeFile(${JSON.stringify(draining)}, '');
          for (let i = 0; i < 200; i++) {
            if (await fs.access(${JSON.stringify(release)}).then(() => true, () => false)) break;
            await delay(20);
          }
        }
        return rm(path, ...args);
      };
      syncBuiltinESMExports();
    `);
    await expect.poll(() => access(draining).then(() => true, () => false)).toBe(true);
    const old = await readFile(f.endpointFile, 'utf8');
    const client = f.client();
    const replacement = ready(client.process);
    void replacement.catch(() => {});
    try {
      await expect.poll(async () => (await readdir(f.directory)).some((name) =>
        name.startsWith('.client.') && name.split('.')[3] === String(client.process.pid))).toBe(true);
      await expect(f.control.listAccounts()).rejects.toThrow();
    } finally {
      await writeFile(release, '');
      expect(await service.exited).toEqual([0, null]);
    }
    expect(await replacement).not.toBe(old);
    await send(client.process, 'key');
    expect(await send(client.process, 'session')).toMatchObject({ token: expect.any(String), endpoint: await replacement });
  } finally { await f.clean(); }
}, 25_000);

it('refreshes an issued token with twenty seconds left', async () => {
  const f = await fixture();
  try {
    const client = f.client();
    await ready(client.process);
    await send(client.process, 'key');
    const first = await send<{ token: string }>(client.process, 'session');
    const next = await send<{ token: string }>(client.process, 'near-expiry');
    expect(next.token).not.toBe(first.token);
  } finally { await f.clean(); }
}, 25_000);

it('waits beyond two seconds for an existing cold start, then recovers after service SIGKILL', async () => {
  const f = await fixture();
  try {
    const slow = f.service(`
      import { Server } from 'node:net';
      const listen = Server.prototype.listen;
      Server.prototype.listen = function (...args) {
        if (typeof args[0] !== 'string') return listen.apply(this, args);
        const ready = args.pop();
        return listen.call(this, ...args, () => setTimeout(ready, 2800));
      };
    `);
    await expect.poll(() => access(f.lock).then(() => true, () => false)).toBe(true);
    const first = f.client(), second = f.client();
    const endpoints = await Promise.all([ready(first.process), ready(second.process)]);
    expect(endpoints[0]).toBe(endpoints[1]);
    slow.process.kill('SIGINT');
    await delay(idleMs);
    expect(await send(second.process, 'accounts')).toEqual([]);
    await send(second.process, 'key');
    await send(second.process, 'session');
    slow.process.kill('SIGKILL');
    expect(await slow.exited).toEqual([null, 'SIGKILL']);
    await writeFile(join(f.directory, 'endpoint.123'), 'old', { mode: 0o600 });
    await writeFile(join(f.directory, 'control.sock.auth.123.tmp'), 'old', { mode: 0o600 });
    const restarted = f.service();
    await expect.poll(async () => JSON.parse(await readFile(f.lock, 'utf8')).pid).toBe(restarted.process.pid);
    await expect.poll(() => f.control.listAccounts()).toMatchObject([{ providerId: 'mistral-key' }]);
    expect((await f.control.listSessions({ ownerScopeRef: OWNER }))[0]).toMatchObject({ revoked: false });
    restarted.process.kill('SIGTERM');
    expect(await restarted.exited).toEqual([0, null]);
    await expect(access(f.lock)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(access(f.endpointFile)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally { await f.clean(); }
}, 25_000);

it('waits for an admitted request after the last client closes', async () => {
  const f = await fixture();
  try {
    const admitted = join(f.directory, 'test-admitted'), release = join(f.directory, 'test-release');
    const service = f.service(`
      import { access, writeFile } from 'node:fs/promises';
      import { setTimeout as delay } from 'node:timers/promises';
      globalThis.fetch = async (url) => {
        if (String(url) !== 'https://api.mistral.ai/v1/chat/completions') throw new Error('Unexpected provider endpoint');
        await writeFile(${JSON.stringify(admitted)}, 'admitted');
        for (let attempt = 0; attempt < 300; attempt++) {
          if (await access(${JSON.stringify(release)}).then(() => true, () => false)) {
            return Response.json({ id: 'offline', model: 'mistral-medium-3.5',
              choices: [{ message: { role: 'assistant', content: 'Finished offline' }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
          }
          await delay(25);
        }
        throw new Error('Test reply was never released');
      };
    `);
    await expect.poll(() => access(f.lock).then(() => true, () => false)).toBe(true);
    const client = f.client(), endpoint = await ready(client.process);
    await send(client.process, 'key');
    const { token } = await send<{ token: string }>(client.process, 'session');
    const inference = fetch(`${endpoint}/v1/messages`, { method: 'POST',
      headers: { 'x-api-key': token, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mistral-medium-3.5', max_tokens: 32, messages: [{ role: 'user', content: 'Hello' }] }),
      signal: AbortSignal.timeout(8_000),
    }).then(async (response) => response.json());
    void inference.catch(() => {});
    await expect.poll(() => access(admitted).then(() => true, () => false)).toBe(true);
    client.process.send('stop');
    expect(await client.exited).toEqual([0, null]);
    await delay(2 * idleMs);
    expect(await readFile(f.endpointFile, 'utf8')).toBe(endpoint);
    await writeFile(release, '');
    expect(await inference).toMatchObject({ content: [{ type: 'text', text: 'Finished offline' }] });
    expect(await service.exited).toEqual([0, null]);
  } finally { await f.clean(); }
}, 25_000);
