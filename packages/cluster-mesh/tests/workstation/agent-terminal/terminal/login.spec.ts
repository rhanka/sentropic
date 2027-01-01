// SPDX-License-Identifier: Apache-2.0
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { afterEach, expect, it, vi } from 'vitest';
import { createModels } from '../../../../src/workstation/agent-terminal/models/index.js';
import { createDesk, row } from './support.js';

const KEY = 'synthetic-mistral-subscription-key';
const TOKEN = 'synthetic-mistral-exchange-token';
const PREVIOUS = 'synthetic-previous-key';
const SIGN_IN = '/api/vibe/sign-in';
const BROWSER = 'https://console.mistral.ai/sign-in/fake';
const nativeFetch = globalThis.fetch;

let server: Server | undefined;
let desk: ReturnType<typeof createDesk> | undefined;

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  if (server) {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
    server = undefined;
  }
  desk?.remove();
  desk = undefined;
});

it.each([
  ['approved', 0, 'Mistral subscription connected.'],
  ['in session', 0, 'Mistral subscription connected.'],
  ['refused', 1, 'Mistral sign-in could not be completed.'],
  ['expired', 1, 'Mistral sign-in could not be completed.'],
  ['deadline elapsed', 1, 'Mistral sign-in timed out.'],
  ['cancelled', 1, 'Mistral sign-in cancelled.'],
  ['network lost', 1, 'Mistral sign-in could not be completed.'],
  ['key refused', 1, 'Mistral sign-in could not be completed.'],
] as const)('handles subscription sign-in when %s', async (outcome, code, message) => {
  const terminal = desk = createDesk();
  let saved = PREVIOUS;
  const importKey = vi.fn(async (key: string) => { saved = key; });
  const requested: string[] = [];
  const exchangeTokens: unknown[] = [];
  const checkedKeys: (string | undefined)[] = [];
  server = createServer(async (request, response) => {
    const path = request.url ?? '';
    requested.push(path);
    const json = (body: object, status = 200) =>
      response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (path === SIGN_IN) {
      return json({ process_id: 'fake', sign_in_url: BROWSER, poll_url: `https://console.mistral.ai${SIGN_IN}/fake/poll`,
        expires_at: new Date(Date.now() + (outcome === 'deadline elapsed' ? -1 : 60_000)).toISOString() });
    }
    if (path.endsWith('/poll')) {
      if (outcome === 'refused') return json({ status: 'denied', message: `${TOKEN} ${KEY}` });
      if (outcome === 'expired') return json({ message: `${TOKEN} ${KEY}` }, 410);
      if (outcome === 'network lost') return request.socket.destroy();
      return json({ status: 'completed', exchange_token: TOKEN });
    }
    if (path.endsWith('/exchange')) {
      const body: Buffer[] = [];
      for await (const chunk of request) body.push(chunk);
      exchangeTokens.push(JSON.parse(Buffer.concat(body).toString()).exchange_token);
      if (outcome === 'cancelled') terminal.interrupt();
      return json({ api_key: KEY });
    }
    if (path === '/v1/models') {
      checkedKeys.push(request.headers.authorization);
      if (outcome === 'key refused') return json({ message: `${TOKEN} ${KEY}` }, 403);
      return json({ data: [] });
    }
    return json({}, 404);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Fake Mistral server did not listen');
  vi.stubGlobal('fetch', ((url, init) => {
    const target = new URL(String(url));
    if (!['https://console.mistral.ai', 'https://api.mistral.ai'].includes(target.origin)) {
      throw new Error('Unexpected request');
    }
    return nativeFetch(`http://127.0.0.1:${address.port}${target.pathname}`, init);
  }) satisfies typeof fetch);
  const logs = [vi.spyOn(console, 'log'), vi.spyOn(console, 'info'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error')];
  const models = createModels({ folder: terminal.folder, stateDir: terminal.stateDir, idleMs: 0, gateway: {
    importKey, accounts: async () => [], ensure: async () => ({ endpoint: '', token: '' }), stop: async () => {},
  } });
  terminal.parts = { models: { ...models, models: async () => [row('mistral-a', 'mistral')] } };

  if (outcome === 'in session') {
    terminal.typed = ['', '/login', 'hello', '/exit'];
    expect(await terminal.run()).toBe(code);
    expect(terminal.did).toContain('mistral-a <- hello');
  } else {
    expect(await terminal.run('login')).toBe(code);
    expect(terminal.prompts).toEqual([]);
  }
  expect(terminal.out).toContain(message);
  if (outcome !== 'deadline elapsed') expect(terminal.out).toContain(BROWSER);
  if (code === 0 || outcome === 'key refused') {
    expect(requested).toEqual([SIGN_IN, `${SIGN_IN}/fake/poll`, `${SIGN_IN}/fake/exchange`, '/v1/models']);
    expect(exchangeTokens).toEqual([TOKEN]);
    expect(checkedKeys).toEqual([`Bearer ${KEY}`]);
  }
  expect(saved).toBe(code === 0 ? KEY : PREVIOUS);
  expect(importKey).toHaveBeenCalledTimes(code === 0 ? 1 : 0);
  const outputs = JSON.stringify([terminal.out, terminal.answer, terminal.prompts, terminal.did,
    terminal.records, terminal.instructions, logs.map((log) => log.mock.calls)]);
  expect(outputs).not.toContain(KEY);
  expect(outputs).not.toContain(TOKEN);
});
