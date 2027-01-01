import { it, expect } from 'vitest';
import { chmod, mkdtemp, rename, rm, stat, symlink, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startControlSocket } from '../src/node/control-socket.js';
import { ControlServer } from '../src/node/control-server.js';
import { createGatewayControlClient } from '../src/node/control-client.js';
import { GatewaySessionService, type StoredState } from '../src/session-service.js';
it('uses the private published socket client and binds its authenticated owner', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gw-socket-'));
  let state: StoredState = { schemaVersion: 1, revision: 0, sessions: {}, receipts: {} };
  const service = new GatewaySessionService({ load: async () => state, compareAndSet: async (_, next) => { state = next; return { revision: next.revision }; } });
  const imported: string[] = [];
  const path = join(dir, 'control.sock');
  const stop = await startControlSocket(path, new ControlServer({ service, ownerScopeRef: 'owner-a', controlToken: 'trusted-control-token', accounts: {
    async importMistralKey(key) {
      if (key === 'synthetic-refusal') throw Object.assign(new Error(key), { code: key });
      imported.push(key);
      return { accountId: 'direct-account', label: 'Mistral' };
    },
    async listAccounts() { return []; },
  } }), 'trusted-control-token');
  try {
    const client = createGatewayControlClient({ controlSocket: path });
    const input = { ownerScopeRef: 'owner-a', workspaceRef: 'w', clientSessionRef: 'c' };
    const issued = await client.acquireSession(input);
    expect(issued.key).toBeDefined();
    const inference = createGatewayControlClient({ controlSocket: path, token: issued.key });
    await expect(inference.importMistralKey('synthetic-key')).rejects.toMatchObject({ code: 'CONTROL-UNAUTHENTICATED' });
    expect(imported).toEqual([]);
    expect(await client.importMistralKey('synthetic-key')).toEqual({ accountId: 'direct-account', label: 'Mistral' });
    expect(imported).toEqual(['synthetic-key']);
    await expect(client.importMistralKey('synthetic-refusal')).rejects.toMatchObject({ code: 'CONTROL-BAD-BODY',
      message: 'gateway control operation refused' });
    expect((await client.acquireSession(input)).key).toBe(issued.key);
    await expect(client.listSessions({ ownerScopeRef: 'owner-b' })).rejects.toMatchObject({ code: 'CONTROL-UNAUTHENTICATED' });
    await expect(createGatewayControlClient({ controlSocket: path, token: issued.key }).listSessions({ ownerScopeRef: 'owner-a' })).rejects.toMatchObject({ code: 'CONTROL-UNAUTHENTICATED' });
    expect(JSON.stringify(await client.listSessions({ ownerScopeRef: 'owner-a' }))).not.toContain(issued.key!);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await stat(`${path}.auth`)).mode & 0o777).toBe(0o600);
    await chmod(`${path}.auth`, 0o644);
    await expect(client.listAccounts()).rejects.toThrow(/private/i);
    await chmod(`${path}.auth`, 0o600);
    await rename(`${path}.auth`, `${path}.backup`);
    await symlink(`${path}.backup`, `${path}.auth`);
    await expect(client.listAccounts()).rejects.toMatchObject({ code: 'ELOOP' });
    await unlink(`${path}.auth`);
    await rename(`${path}.backup`, `${path}.auth`);
  } finally { await stop(); await rm(dir, { recursive: true, force: true }); }
});

it('rejects an aborted socket request with the abort reason', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gw-abort-'));
  const state: StoredState = { schemaVersion: 1, revision: 0, sessions: {}, receipts: {} };
  const service = new GatewaySessionService({ load: async () => state, compareAndSet: async (_, next) => ({ revision: next.revision }) });
  let entered!: () => void;
  let release!: () => void;
  const arrived = new Promise<void>((resolve) => { entered = resolve; });
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const path = join(dir, 'control.sock');
  const stop = await startControlSocket(path, new ControlServer({ service, ownerScopeRef: 'owner-a', controlToken: 'trusted-control-token', accounts: {
    async importMistralKey() {
      entered();
      await pending;
      return { accountId: 'direct-account', label: 'Mistral' };
    },
    async listAccounts() { return []; },
  } }), 'trusted-control-token');
  try {
    const client = createGatewayControlClient({ controlSocket: path });
    const controller = new AbortController();
    const reason = 'Mistral sign-in cancelled.';
    const saving = client.importMistralKey('synthetic-key', undefined, controller.signal);
    await arrived;
    controller.abort(reason);
    await expect(saving).rejects.toBe(reason);
  } finally {
    release();
    await stop();
    await rm(dir, { recursive: true, force: true });
  }
});
