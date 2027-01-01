// SPDX-License-Identifier: Apache-2.0
import { once } from 'node:events';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createGatewayControlClient } from '@sentropic/llm-gateway/node/control-client';
import { createModels } from '../../../../src/workstation/agent-terminal/models/index.js';
import { launchContract, OWNER } from '../../../../src/workstation/agent-terminal/models/policy.js';
import { startStpModelService } from '../../../../src/workstation/agent-terminal/models/service.js';
import { connectionText } from '../../../../src/workstation/agent-terminal/terminal/texts.js';

it('isolates the writer and serves only an authorized direct Mistral account', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'stp-key-'));
  let admitted!: () => void, release!: () => void;
  const entered = new Promise<void>((resolve) => { admitted = resolve; });
  const pending = new Promise<void>((resolve) => { release = resolve; });
  let refused = false;
  const provider = vi.fn<typeof fetch>(async (url, init) => {
    expect(String(url)).toBe('https://api.mistral.ai/v1/chat/completions');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer synthetic-key');
    expect(new Headers(init?.headers).get('originator')).toBe('sentropic-stp');
    admitted();
    await pending;
    if (refused) return Response.json({ message: 'Unauthorized' }, { status: 401 });
    const { model } = JSON.parse(String(init?.body));
    return Response.json({ id: 'fake', model,
      choices: [{ message: { role: 'assistant', content: 'Synthetic reply' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 4, total_tokens: 9 } });
  });
  let host: Awaited<ReturnType<typeof startStpModelService>> | undefined;
  try {
    host = await startStpModelService(stateDir, provider);
    await expect(startStpModelService(stateDir, provider)).rejects.toThrow(/locked|CONFLICT/i);
    const client = createGatewayControlClient({ controlSocket: host.controlSocket });
    expect(await client.listAccounts()).toEqual([]);
    const session = { ownerScopeRef: OWNER, workspaceRef: 'workspace', clientSessionRef: 'session' };
    await expect(client.acquireSession(session)).rejects.toThrow();
    await client.importMistralKey('synthetic-key');
    const contract = launchContract(await client.listAccounts())!;
    expect(contract.exactModels).toEqual(expect.arrayContaining(['mistral-medium-3.5', 'mistral-5-flash', 'mistral-5-nano']));
    expect(JSON.stringify(contract)).not.toContain('synthetic-key');
    for (const routingContract of [
      { ...contract, authorizedAccountRefs: ['foreign'] },
      { ...contract, rotateAccounts: true },
      { ...contract, exactModels: [...contract.exactModels, 'gpt-6.2-sol'] },
      { ...contract, mapping: { ...contract.mapping!, contentSha256: '0'.repeat(64) } },
    ]) {
      await expect(client.acquireSession({ ...session, routingContract })).rejects.toThrow();
    }
    const { key } = await client.acquireSession({ ...session, routingContract: contract });
    const headers = { 'x-api-key': key!, 'content-type': 'application/json' };
    const inventory = await fetch(`${host.endpoint}/v1/models`, { headers });
    expect(await inventory.json()).toMatchObject({ data: expect.arrayContaining([{ id: 'mistral-medium-3.5',
      owned_by: 'mistral', object: 'model' }]) });
    const models = createModels({ folder: '/synthetic-workspace', stateDir, idleMs: 0, gateway: {
      accounts: () => client.listAccounts(), removeKey: () => client.removeMistralKey(), stop: async () => {},
      ensure: async () => ({ endpoint: host!.endpoint, token: key! }),
      importKey: async (value) => { await client.importMistralKey(value); },
    } });
    expect(await models.find('mistral-medium-3.5')).toMatchObject({ state: 'ready' });
    for (const model of ['mistral-5-flash', 'mistral-5-nano']) {
      expect(await models.find(model)).toMatchObject({ state: 'ready' });
    }
    const send = (model: string) => fetch(`${host!.endpoint}/v1/messages`, { method: 'POST', headers,
      body: JSON.stringify({ model, max_tokens: 128, messages: [{ role: 'user', content: 'Hello' }] }) });
    expect((await send('gpt-6.2-sol')).ok).toBe(false);
    expect(provider).not.toHaveBeenCalled();
    const response = send('mistral-medium-3.5');
    await entered;
    await expect(client.importMistralKey('other-synthetic-key')).rejects.toMatchObject({ code: 'CONTROL-BUSY' });
    await expect(client.removeMistralKey()).rejects.toMatchObject({ code: 'CONTROL-BUSY' });
    release();
    const reply = await response;
    expect(await reply.json()).toMatchObject({ content: [{ type: 'text', text: 'Synthetic reply' }] });
    expect(provider).toHaveBeenCalledTimes(1);
    await host.stop();
    host = await startStpModelService(stateDir, provider);
    const reopened = createGatewayControlClient({ controlSocket: host.controlSocket });
    expect(await reopened.listAccounts()).toMatchObject([{ providerId: 'mistral-key', status: 'active' }]);
    expect(await (await send('mistral-medium-3.5')).json()).toMatchObject({ content: [{ type: 'text', text: 'Synthetic reply' }] });
    for (const model of ['mistral-5-flash', 'mistral-5-nano']) {
      expect(await (await send(model)).json()).toMatchObject({ model, content: [{ type: 'text', text: 'Synthetic reply' }] });
    }
    refused = true;
    expect((await send('mistral-medium-3.5')).ok).toBe(false);
    expect(await models.find('mistral-medium-3.5')).toMatchObject({ state: 'login', note: expect.stringContaining('refused the connection. Use /login') });
    const expiresAt = '2000-01-01T00:00:00.000Z';
    await reopened.importMistralKey('synthetic-key', expiresAt);
    expect(await reopened.listAccounts()).toMatchObject([{ status: 'reauth_required', expiresAt }]);
    expect(await models.find('mistral-medium-3.5')).toMatchObject({ state: 'login', note: expect.stringContaining('expired. Use /login') });
    await reopened.removeMistralKey();
    expect(await reopened.listAccounts()).toEqual([]);
    await expect(reopened.acquireSession({ ...session, routingContract: contract })).rejects.toThrow();
  } finally {
    release();
    await host?.stop();
    await rm(stateDir, { recursive: true, force: true });
  }
});

it('preserves cancellation and expiry reasons when a control socket import is aborted', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stp-abort-'));
  const controlSocket = join(dir, 'control.sock');
  let entered!: () => void;
  const nextImport = () => new Promise<void>((resolve) => { entered = resolve; });
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const { op } = JSON.parse(Buffer.concat(chunks).toString()) as { op: string };
      if (op === 'listAccounts') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, result: [] }));
        return;
      }
      if (op === 'importMistralKey') entered();
    });
  });
  try {
    await chmod(dir, 0o700);
    await writeFile(`${controlSocket}.auth`, 'synthetic-control-token', { mode: 0o600 });
    await chmod(`${controlSocket}.auth`, 0o600);
    server.listen(controlSocket);
    await once(server, 'listening');
    await chmod(controlSocket, 0o600);
    const words = connectionText();
    const client = createGatewayControlClient({ controlSocket });
    const fetchStub = vi.fn<typeof fetch>(async () => Response.json({ data: [] }));
    vi.stubGlobal('fetch', fetchStub);
    const models = createModels({ folder: '/synthetic-workspace', stateDir: dir, idleMs: 0, gateway: {
      accounts: () => client.listAccounts(), removeKey: async () => { await client.removeMistralKey(); }, stop: async () => {},
      ensure: async () => ({ endpoint: '', token: '' }),
      importKey: async (value, signal, expiresAt) => { await client.importMistralKey(value, expiresAt, signal); },
    } });
    for (const reason of [words.cancelled, words.expired]) {
      const arrived = nextImport();
      const controller = new AbortController();
      const saving = models.importKey('synthetic-key', controller.signal);
      await arrived;
      controller.abort(reason);
      await expect(saving).rejects.toThrow(`${reason} ${words.saveNone}`);
    }
    const arrived = nextImport();
    const controller = new AbortController();
    const direct = client.importMistralKey('synthetic-key', undefined, controller.signal);
    await arrived;
    controller.abort(words.cancelled);
    await expect(direct).rejects.toBe(words.cancelled);
  } finally {
    vi.unstubAllGlobals();
    if (server.listening) {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    }
    await rm(dir, { recursive: true, force: true });
  }
});
