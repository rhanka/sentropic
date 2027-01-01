// SPDX-License-Identifier: Apache-2.0
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createGatewayControlClient } from '@sentropic/llm-gateway/node/control-client';
import { createAgentSession } from '../../../../../chat-core/src/agent.js';
import { runStp } from '../../../../src/workstation/agent-terminal/index.js';
import { createHands } from '../../../../src/workstation/agent-terminal/hands/index.js';
import { loadBash } from '../../../../src/workstation/agent-terminal/hands/bash-port.js';
import { DEFAULT_WORKSTATION_POLICY } from '../../../../src/workstation/lane-pilot/policy.js';
import { createModels } from '../../../../src/workstation/agent-terminal/models/index.js';
import { launchContract, OWNER } from '../../../../src/workstation/agent-terminal/models/policy.js';
import { startStpModelService } from '../../../../src/workstation/agent-terminal/models/service.js';

it('runs two offline bash tool rounds through the real stp and the private service', async () => {
  const base = await mkdtemp(join(tmpdir(), 'stp-pipe-'));
  const stateDir = join(base, 'service'), folder = join(base, 'work');
  const model = 'mistral-medium-3.5';
  const messages: { role: string; content: string }[][] = [];
  const scripts = ['grep heron birds | tr a-z A-Z > note', 'if cat .env || cat note; then exit 91; fi; grep heron birds | tr a-z A-Z'];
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
      removeKey: () => client.removeMistralKey(),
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

it('saves what the real shell changes, call after call, and drops a failed script', async () => {
  const base = await mkdtemp(join(tmpdir(), 'stp-file-tool-'));
  const folder = join(base, 'work');
  try {
    await mkdir(join(folder, '.git'), { recursive: true });
    await writeFile(join(folder, 'note'), 'original café\n');
    const { hands } = createHands({ folder, canAct: true, bash: await loadBash(),
      closedSpace: { home: base, env: { HOME: base }, policy: DEFAULT_WORKSTATION_POLICY } });
    const bash = hands.find(({ name }) => name === 'bash')!;
    const read = hands.find(({ name }) => name === 'read')!;
    const allowed = { allow: true as const, space: 'closed' as const, network: false, gitWrite: false };
    const signal = new AbortController().signal;

    const run = (command: string) => bash.run({ command }, allowed, signal, async () => true);
    expect(await run("cat note; printf 'café saved\\n' > note; cat note")).toMatchObject({ status: 'ok', text: expect.stringContaining('replace "note"') });
    expect(await read.run({ path: 'note' }, allowed, signal)).toMatchObject({ status: 'ok', text: expect.stringContaining('1\tcafé saved') });
    expect(await run('mkdir -p d/e && printf "a\\n" > d/one && printf "a\\n" > d/e/two && cp note d/three')).toMatchObject({ status: 'ok' });
    expect(await run('sed -i s/a/b/ d/one d/e/two d/three')).toMatchObject({ status: 'ok' });
    expect(await readFile(join(folder, 'd/e/two'), 'utf8')).toBe('b\n');
    expect(await run('mv d/one moved && cat d/e/two && rm -r d/e')).toMatchObject({ status: 'ok', text: expect.stringContaining('move "d/one" -> "moved"') });
    await expect(readFile(join(folder, 'd/e/two'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await run('cat d/three; rm -rf d; mkdir d; printf x > d/out')).toMatchObject({ status: 'ok', text: expect.stringContaining('- remove folder "d"\n- new folder "d"\n- create "d/out"') });
    expect(await run('cd d; export X=1; printf x > lost && false')).toMatchObject({ status: 'error', exitCode: 1, text: expect.stringContaining('- "d/lost"') });
    await expect(readFile(join(folder, 'd/lost'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await run('echo "$PWD:$X"')).toMatchObject({ status: 'ok', text: '/workspace:\n' });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
