// SPDX-License-Identifier: Apache-2.0
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createGatewayControlClient } from '@sentropic/llm-gateway/node/control-client';
import { createAgentSession } from '../../../../../chat-core/src/agent.js';
import { runStp } from '../../../../src/workstation/agent-terminal/index.js';
import { createModels } from '../../../../src/workstation/agent-terminal/models/index.js';
import { launchContract, OWNER } from '../../../../src/workstation/agent-terminal/models/policy.js';
import { startStpModelService } from '../../../../src/workstation/agent-terminal/models/service.js';

it('isolates the writer and serves only an authorized direct Mistral account', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'stp-key-'));
  let admitted!: () => void, release!: () => void;
  const entered = new Promise<void>((resolve) => { admitted = resolve; });
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const provider = vi.fn<typeof fetch>(async (url, init) => {
    expect(String(url)).toBe('https://api.mistral.ai/v1/chat/completions');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer synthetic-key');
    expect(new Headers(init?.headers).get('originator')).toBe('sentropic-stp');
    admitted();
    await pending;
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
      accounts: () => client.listAccounts(), stop: async () => {},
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
    await expect(client.importMistralKey('other-synthetic-key')).rejects.toMatchObject({ code: 'CONTROL-BAD-BODY' });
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
  } finally {
    release();
    await host?.stop();
    await rm(stateDir, { recursive: true, force: true });
  }
});

const { loadBash } = await import('../../../../src/workstation/agent-terminal/hands/bash-port.js');
const bashAvailable = await loadBash().then(() => true, (error: NodeJS.ErrnoException) => {
  if (['ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND', 'ERR_LOAD_URL'].includes(error.code ?? '')) return false;
  throw error;
});

it.skipIf(!bashAvailable)('runs two offline bash tool rounds through the real stp and the private service', async () => {
  const base = await mkdtemp(join(tmpdir(), 'stp-pipe-'));
  const stateDir = join(base, 'service'), folder = join(base, 'work');
  const model = 'mistral-medium-3.5';
  const messages: { role: string; content: string }[][] = [];
  const scripts = ['grep heron birds | tr a-z A-Z > note', 'if cat .env; then exit 91; fi; cat note'];
  const fake = vi.fn<typeof fetch>(async (_url, init) => {
    const request = JSON.parse(String(init?.body));
    messages.push(request.messages);
    expect(request.model).toBe(model);
    const index = messages.length - 1;
    const command = scripts[index];
    return Response.json({ id: `fake-${index}`, model,
      choices: [{ message: command ? { role: 'assistant', content: '', tool_calls: [{ id: `call-${index}`,
        type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command }) } }] }
        : { role: 'assistant', content: 'Found the heron' }, finish_reason: command ? 'tool_calls' : 'stop' }],
      usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } });
  });
  let service: Awaited<ReturnType<typeof startStpModelService>> | undefined;
  try {
    await mkdir(join(folder, '.git'), { recursive: true });
    await writeFile(join(folder, 'birds'), 'heron\nwren\n');
    await writeFile(join(folder, '.env'), 'TEST_PRIVATE_VALUE=hide-this-synthetic-value');
    const config = join(base, '.config', 'sentropic', 'stp');
    await mkdir(config, { recursive: true });
    await writeFile(join(config, 'config.json'), JSON.stringify({ defaultModel: model }), { mode: 0o600 });
    service = await startStpModelService(stateDir, fake);
    const client = createGatewayControlClient({ controlSocket: service.controlSocket });
    await client.importMistralKey('synthetic-key');
    const routingContract = launchContract(await client.listAccounts())!;
    const { key } = await client.acquireSession({ ownerScopeRef: OWNER, routingContract, workspaceRef: folder, clientSessionRef: 'pipeline' });
    const models = createModels({ folder, stateDir, idleMs: 0, gateway: {
      accounts: () => client.listAccounts(), stop: async () => {},
      ensure: async () => ({ endpoint: service!.endpoint, token: key! }),
      importKey: async (value) => { await client.importMistralKey(value); },
    } });
    let answer = '', screen = '';
    const code = await runStp(['-p', 'Find the heron'], { start: folder, env: { HOME: base, PATH: '' }, models,
      absent: null, createAgent: createAgentSession, parts: { messages: null,
        answer: { write: (text) => { answer += text; } },
        screen: { line: (_kind, text) => { screen += text; }, text: (text) => { screen += text; }, status() {}, settle() {} },
      } });
    expect(code, screen).toBe(0);
    expect(answer).toBe('Found the heron\n');
    expect(fake).toHaveBeenCalledTimes(3);
    const results = JSON.stringify(messages[2]);
    expect(results).toContain('HERON');
    expect(results).not.toContain('hide-this-synthetic-value');
    expect(await readFile(join(folder, 'birds'), 'utf8')).toBe('heron\nwren\n');
    await expect(readFile(join(folder, 'note'))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await service?.stop();
    await rm(base, { recursive: true, force: true });
  }
});
