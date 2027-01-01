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
  ['refused', 1, 'Mistral refused the connection. Use /login to reconnect.'],
  ['refused in French', 1, 'Mistral a refusé la connexion. Relancez /login.'],
  ['expired', 1, 'The Mistral connection expired. Use /login to reconnect.'],
  ['deadline elapsed', 1, 'The Mistral connection expired. Use /login to reconnect.'],
  ['cancelled', 1, 'Mistral sign-in cancelled.'],
  ['network lost', 1, 'Network connection lost.'],
  ['key refused', 1, 'Mistral did not accept the key.'],
  ['busy', 1, 'Another request is running. Try again when the answer is finished.'],
  ['interrupted save', 1, 'Mistral sign-in cancelled. A Mistral connection is saved.'],
  ['failed save', 1, 'Mistral sign-in could not be completed. No Mistral connection is saved.'],
] as const)('handles subscription sign-in when %s', async (outcome, code, message) => {
  const terminal = desk = createDesk();
  let saved = PREVIOUS;
  const expiry = '2035-01-02T03:04:05.000Z';
  const importKey = vi.fn(async (key: string, signal?: AbortSignal) => {
    if (outcome === 'busy') throw Object.assign(new Error(), { code: 'CONTROL-BUSY' });
    if (outcome === 'failed save') { saved = ''; throw new Error(); }
    saved = key;
    if (outcome === 'interrupted save') {
      terminal.interrupt();
      signal?.throwIfAborted();
    }
  });
  const accounts = vi.fn(async () => saved ? [{
    providerId: 'mistral-key', accountId: 'synthetic-id', status: 'active', createdAt: expiry, updatedAt: expiry,
  }] : []);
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
      if (outcome === 'refused' || outcome === 'refused in French') return json({ status: 'denied', message: `${TOKEN} ${KEY}` });
      if (outcome === 'expired') return json({ message: `${TOKEN} ${KEY}` }, 410);
      if (outcome === 'network lost') return request.socket.destroy();
      return json({ status: 'completed', exchange_token: TOKEN });
    }
    if (path.endsWith('/exchange')) {
      const body: Buffer[] = [];
      for await (const chunk of request) body.push(chunk);
      exchangeTokens.push(JSON.parse(Buffer.concat(body).toString()).exchange_token);
      if (outcome === 'cancelled') terminal.interrupt();
      return json({ api_key: KEY, expires_at: expiry });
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
    importKey, accounts, removeKey: async () => {}, ensure: async () => ({ endpoint: '', token: '' }), stop: async () => {},
  } });
  terminal.parts = {
    ...(outcome === 'refused in French' ? { env: { LANG: 'fr_CA' } } : {}),
    models: { ...models, models: async () => [row('mistral-a', 'mistral')],
      find: async () => row('mistral-a', 'mistral', 'answers') },
  };

  if (outcome === 'in session') {
    terminal.typed = ['', '/login', 'hello', '/exit'];
    expect(await terminal.run()).toBe(code);
    expect(terminal.did).toContain('mistral-a <- hello');
    expect(terminal.did).toContain('use mistral-a');
  } else {
    expect(await terminal.run('login')).toBe(code);
    expect(terminal.prompts).toEqual([]);
  }
  expect(terminal.out).toContain(message);
  if (outcome !== 'deadline elapsed') {
    expect(terminal.out).toContain(BROWSER);
    expect(terminal.out).toMatch(outcome === 'refused in French' ? /dans les \d+ s\. Ctrl-C/ : /within \d+s\. Ctrl-C/);
  }
  if (code === 0 || outcome === 'key refused') {
    expect(requested).toEqual([SIGN_IN, `${SIGN_IN}/fake/poll`, `${SIGN_IN}/fake/exchange`, '/v1/models']);
    expect(exchangeTokens).toEqual([TOKEN]);
    expect(checkedKeys).toEqual([`Bearer ${KEY}`]);
  }
  const attemptedSave = code === 0 || ['busy', 'interrupted save', 'failed save'].includes(outcome);
  expect(saved).toBe(code === 0 || outcome === 'interrupted save' ? KEY : outcome === 'failed save' ? '' : PREVIOUS);
  expect(importKey).toHaveBeenCalledTimes(Number(attemptedSave));
  if (attemptedSave) expect(importKey).toHaveBeenCalledWith(KEY, expect.any(AbortSignal), expiry);
  expect(accounts).toHaveBeenCalledTimes(Number(attemptedSave && code !== 0));
  const outputs = JSON.stringify([terminal.out, terminal.answer, terminal.prompts, terminal.did,
    terminal.records, terminal.instructions, logs.map((log) => log.mock.calls)]);
  expect(outputs).not.toContain(KEY);
  expect(outputs).not.toContain(TOKEN);
});

it.each([
  ['logout', 'yes', true],
  ['logout', '', false],
  ['logout', 'no', false],
  ['/logout', 'yes', true],
] as const)('asks for confirmation once before %s with %j', async (command, answer, confirmed) => {
  const terminal = desk = createDesk();
  terminal.typed = command === '/logout' ? ['', command, answer, '/exit'] : [answer];
  const code = command === '/logout' ? await terminal.run() : await terminal.run(command);
  expect(code).toBe(confirmed ? 0 : 1);
  expect(terminal.prompts.filter(prompt => prompt.includes('Disconnect Mistral'))).toHaveLength(1);
  expect(terminal.did.filter(action => action === 'remove Mistral key')).toHaveLength(Number(confirmed));
  expect(terminal.out.includes('Mistral disconnected.')).toBe(confirmed);
});

it.each([
  ['English', {}, 'The Mistral connection is saved, but already expired. Use /login to reconnect.', 'Mistral subscription connected.'],
  ['French', { LANG: 'fr_CA' }, 'La connexion à Mistral est enregistrée, mais déjà expirée. Relancez /login.', 'Abonnement Mistral connecté.'],
] as const)('warns in %s when a saved subscription key is already expired', async (_language, env, expected, connected) => {
  const terminal = desk = createDesk();
  const expiredAt = '2000-01-01T00:00:00.000Z';
  const importKey = vi.fn(async () => {});
  server = createServer((request, response) => {
    const path = request.url ?? '';
    const json = (body: object) => response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (path === SIGN_IN) {
      return json({ process_id: 'fake', sign_in_url: BROWSER, poll_url: `https://console.mistral.ai${SIGN_IN}/fake/poll`,
        expires_at: new Date(Date.now() + 60_000).toISOString() });
    }
    if (path.endsWith('/poll')) return json({ status: 'completed', exchange_token: TOKEN });
    if (path.endsWith('/exchange')) return json({ api_key: KEY, expires_at: expiredAt });
    if (path === '/v1/models') return json({ data: [] });
    return response.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Fake Mistral server did not listen');
  vi.stubGlobal('fetch', ((url, init) => {
    const target = new URL(String(url));
    return nativeFetch(`http://127.0.0.1:${address.port}${target.pathname}`, init);
  }) satisfies typeof fetch);
  const models = createModels({ folder: terminal.folder, stateDir: terminal.stateDir, idleMs: 0, gateway: {
    importKey, accounts: async () => [], removeKey: async () => {}, ensure: async () => ({ endpoint: '', token: '' }), stop: async () => {},
  } });
  terminal.parts = { env, models };
  expect(await terminal.run('login')).toBe(1);
  expect(importKey).toHaveBeenCalledWith(KEY, expect.any(AbortSignal), expiredAt);
  expect(terminal.out).toContain(expected);
  expect(terminal.out).not.toContain(connected);
});

it.each([
  ['removed despite error', false, 'none', 'Mistral sign-out failed. No Mistral connection is saved.'],
  ['still saved', false, 'active', 'Mistral sign-out failed. A Mistral connection is saved.'],
  ['busy while saved', true, 'active', 'Another request is running. Try again when the answer is finished. A Mistral connection is saved.'],
  ['unverifiable state', false, 'error', 'Mistral sign-out failed. Could not verify the saved connection.'],
] as const)('re-checks saved accounts after a failed sign-out (%s)', async (_case, busy, state, expected) => {
  const terminal = desk = createDesk();
  const active = { providerId: 'mistral-key', accountId: 'synthetic-id', status: 'active' as const,
    createdAt: '2035-01-02T03:04:05.000Z', updatedAt: '2035-01-02T03:04:05.000Z' };
  let calls = 0;
  const accounts = vi.fn(async () => {
    if (calls++ === 0) return [active];
    if (state === 'error') throw new Error('unreachable');
    return state === 'none' ? [] : [active];
  });
  const removeKey = vi.fn(async () => {
    throw busy ? Object.assign(new Error(), { code: 'CONTROL-BUSY' }) : new Error();
  });
  const models = createModels({ folder: terminal.folder, stateDir: terminal.stateDir, idleMs: 0, gateway: {
    importKey: async () => {}, accounts, removeKey, ensure: async () => ({ endpoint: '', token: '' }), stop: async () => {},
  } });
  terminal.typed = ['yes'];
  terminal.parts = { models };
  expect(await terminal.run('logout')).toBe(1);
  expect(removeKey).toHaveBeenCalledTimes(1);
  expect(accounts).toHaveBeenCalledTimes(2);
  expect(terminal.out).toContain(expected);
  expect(terminal.out).not.toContain('Mistral disconnected.');
});

it.each([['logout'], ['/logout']] as const)('reports no saved connection and exits cleanly for %s', async (command) => {
  const terminal = desk = createDesk();
  const removeKey = vi.fn(async () => {});
  const accounts = vi.fn(async () => []);
  const models = createModels({ folder: terminal.folder, stateDir: terminal.stateDir, idleMs: 0, gateway: {
    importKey: async () => {}, accounts, removeKey, ensure: async () => ({ endpoint: '', token: '' }), stop: async () => {},
  } });
  terminal.typed = command === '/logout' ? ['', command, '/exit'] : [];
  terminal.parts = { models: { ...models, models: async () => [row('mistral-a', 'mistral')], find: async () => row('mistral-a', 'mistral') } };
  expect(command === '/logout' ? await terminal.run() : await terminal.run(command)).toBe(0);
  expect(accounts).toHaveBeenCalledTimes(1);
  expect(removeKey).not.toHaveBeenCalled();
  expect(terminal.prompts.filter(prompt => prompt.includes('Disconnect Mistral'))).toEqual([]);
  expect(terminal.out).toContain('No Mistral connection is saved.');
  expect(terminal.out).not.toContain('Mistral disconnected.');
});

it('ignores an unreadable sign-in expiry date and keeps the five-minute deadline', async () => {
  const terminal = desk = createDesk();
  const importKey = vi.fn(async () => {});
  server = createServer((request, response) => {
    const path = request.url ?? '';
    const json = (body: object) => response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (path === SIGN_IN) {
      return json({ process_id: 'fake', sign_in_url: BROWSER, poll_url: `https://console.mistral.ai${SIGN_IN}/fake/poll`,
        expires_at: 'not-a-date' });
    }
    if (path.endsWith('/poll')) return json({ status: 'completed', exchange_token: TOKEN });
    if (path.endsWith('/exchange')) return json({ api_key: KEY, expires_at: '2035-01-02T03:04:05.000Z' });
    if (path === '/v1/models') return json({ data: [] });
    return response.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Fake Mistral server did not listen');
  vi.stubGlobal('fetch', ((url, init) => {
    const target = new URL(String(url));
    return nativeFetch(`http://127.0.0.1:${address.port}${target.pathname}`, init);
  }) satisfies typeof fetch);
  const models = createModels({ folder: terminal.folder, stateDir: terminal.stateDir, idleMs: 0, gateway: {
    importKey, accounts: async () => [], removeKey: async () => {}, ensure: async () => ({ endpoint: '', token: '' }), stop: async () => {},
  } });
  terminal.parts = { models };
  expect(await terminal.run('login')).toBe(0);
  expect(terminal.out).toContain(BROWSER);
  const seconds = Number(/within (\d+)s\. Ctrl-C/.exec(terminal.out)?.[1]);
  expect(seconds).toBeGreaterThan(290);
  expect(seconds).toBeLessThanOrEqual(300);
  expect(terminal.out).toContain('Mistral subscription connected.');
});

it.each([
  ['exchange HTTP 502', {}, 'exchange-502', 'Mistral returned HTTP 502. Use /login to reconnect.'],
  ['exchange HTTP 502 in French', { LANG: 'fr_CA' }, 'exchange-502', 'Mistral a renvoyé HTTP 502. Relancez /login.'],
  ['exchange HTTP 410', { LANG: 'fr_CA' }, 'exchange-410', 'La connexion à Mistral a expiré. Relancez /login.'],
  ['exchange unreadable', {}, 'exchange-bad', 'Mistral returned an unreadable answer. Use /login to reconnect.'],
  ['poll HTTP 404', { LANG: 'fr_CA' }, 'poll-404', 'Mistral a renvoyé HTTP 404. Relancez /login.'],
  ['poll unreadable in French', { LANG: 'fr_CA' }, 'poll-bad', 'Mistral a renvoyé une réponse illisible. Relancez /login.'],
  ['poll error status', { LANG: 'fr_CA' }, 'poll-error', 'Mistral a refusé la connexion. Relancez /login.'],
  ['models HTTP 503', { LANG: 'fr_CA' }, 'models-503', 'Mistral a renvoyé HTTP 503. Relancez /login.'],
  ['models unreadable', {}, 'models-bad', 'Mistral returned an unreadable answer. Use /login to reconnect.'],
] as const)('reports one-sentence cause without secrets on %s', async (_label, env, mode, expected) => {
  const terminal = desk = createDesk(), secretUrl = `https://console.mistral.ai/callback?token=${TOKEN}&key=${KEY}`;
  server = createServer((req, res) => {
    const path = req.url ?? '', json = (body: object, status = 200) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (path === SIGN_IN) return json({ process_id: 'fake', sign_in_url: BROWSER, poll_url: `https://console.mistral.ai${SIGN_IN}/fake/poll?token=${TOKEN}`, expires_at: new Date(Date.now() + 60_000).toISOString() });
    if (path.startsWith(`${SIGN_IN}/fake/poll`)) {
      if (mode === 'poll-404') return json({ detail: secretUrl }, 404);
      if (mode === 'poll-bad') return res.writeHead(200).end(`not-json ${secretUrl}`);
      if (mode === 'poll-error') return json({ status: 'error', message: secretUrl });
      return json({ status: 'completed', exchange_token: TOKEN });
    }
    if (path.endsWith('/exchange')) {
      if (mode === 'exchange-502') return json({ detail: secretUrl }, 502);
      if (mode === 'exchange-410') return json({ detail: secretUrl }, 410);
      if (mode === 'exchange-bad') return res.writeHead(200).end(`<html>${secretUrl}</html>`);
      return json({ api_key: KEY, expires_at: '2035-01-02T03:04:05.000Z' });
    }
    if (path === '/v1/models') return mode === 'models-503' ? json({ detail: secretUrl }, 503) : mode === 'models-bad' ? res.writeHead(200).end(`bad ${secretUrl}`) : json({ data: [] });
    return res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Fake Mistral server did not listen');
  vi.stubGlobal('fetch', ((url, init) => { const target = new URL(String(url)); return nativeFetch(`http://127.0.0.1:${address.port}${target.pathname}${target.search}`, init); }) satisfies typeof fetch);
  const models = createModels({ folder: terminal.folder, stateDir: terminal.stateDir, idleMs: 0, gateway: { importKey: async () => {}, accounts: async () => [], removeKey: async () => {}, ensure: async () => ({ endpoint: '', token: '' }), stop: async () => {} } });
  terminal.parts = { env, models };
  expect(await terminal.run('login')).toBe(1);
  expect(terminal.out).toContain(expected);
  expect(terminal.out).not.toMatch(new RegExp(`${KEY}|${TOKEN}|\\?token=`));
});
