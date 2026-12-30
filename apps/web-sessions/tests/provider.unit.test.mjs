import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const require = createRequire(import.meta.url);
const esbuild = require(process.env.ESBUILD_MODULE || 'esbuild');

test('the provider never presses twice and refuses a tab that moves before the press', async () => {
  const { outputFiles } = await esbuild.build({ entryPoints: ['src/worker/provider.ts'], bundle: true, write: false, format: 'esm' });
  const { createBrowserProvider } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString('base64')}`);
  const address = 'https://copilot.cloud.microsoft/chat/synthetic';
  const record = { id: 'one', provider: 'copilot-web', address };
  const descriptor = { id: record.provider, origins: [new URL(address).origin] };
  const states = new Map();
  const store = { get: async () => ({ record }), sendStates: () => ({
    read: async id => states.get(id), compareAndSet: async (id, phase, next) => {
      if (states.get(id)?.phase !== phase) return false;
      states.set(id, next);
      return true;
    },
  }) };
  let tab = { tabId: 42, address, documentId: 'first' };
  let clicks = 0;
  const port = {
    locate: async () => tab,
    send: async (_target, _session, { inputId }, _signal, pressing) => {
      if (inputId === 'move') tab = { ...tab, documentId: 'second' };
      if (!await pressing()) return { inputId, disposition: 'uncertain' };
      clicks++;
      throw Error('Port disconnected after the click');
    },
  };
  const request = inputId => ({ inputId, text: 'Synthetic question', origin: { by: 'owner' } });
  const signal = new AbortController().signal;
  const provider = createBrowserProvider({ descriptor, store, port });
  assert.deepEqual(await provider.send(record.id, request('move'), signal), {
    inputId: 'move', disposition: 'refused', reason: 'wrong_session',
  });
  assert.equal(clicks, 0);
  assert.deepEqual(await provider.send(record.id, request('lost'), signal), { inputId: 'lost', disposition: 'uncertain' });
  const restarted = createBrowserProvider({ descriptor, store, port });
  assert.deepEqual(await restarted.send(record.id, request('lost'), signal), { inputId: 'lost', disposition: 'uncertain' });
  assert.equal(clicks, 1);
});

test('follow reports done before storage is attempted and keeps it when re-reading fails', async () => {
  const { outputFiles } = await esbuild.build({ entryPoints: ['src/worker/provider.ts'], bundle: true, write: false, format: 'esm' });
  const { createBrowserProvider } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString('base64')}`);
  const address = 'https://copilot.cloud.microsoft/chat/synthetic';
  const record = { id: 'one', provider: 'copilot-web', address };
  const done = { type: 'done', data: { metadata: { state: 'complete', turnKey: 'answer' } } };
  let reads = 0;
  const provider = createBrowserProvider({
    descriptor: { id: record.provider, origins: [new URL(address).origin] },
    store: { get: async () => ({ record }), savePage: async () => assert.fail('No page was read') },
    port: {
      locate: async () => ({ tabId: 7, address, documentId: 'test' }),
      async *follow() { yield done; },
      async read() { reads++; throw Error('The page moved'); },
    },
  });
  const follow = provider.follow(record.id, 'question', new AbortController().signal);
  assert.deepEqual(await follow.next(), { value: done, done: false });
  assert.equal(reads, 0);
  assert.equal((await follow.return()).done, true);
  assert.equal(reads, 1);
});

test('press authorization cannot be reused from another frame document or session', async () => {
  const { outputFiles } = await esbuild.build({ stdin: { resolveDir: process.cwd(), contents: `
    import { createPageChannel } from './src/worker/channel.ts';
    globalThis.run = async () => {
      const address = 'https://copilot.cloud.microsoft/chat/synthetic';
      const target = { tabId: 42, address, documentId: 'one' };
      const channel = createPageChannel();
      let presses = 0;
      const outcomes = [];
      let duplicate = false;
      chrome.tabs.query = async () => [{ id: 42, url: address }, ...(duplicate ? [{ id: 43, url: address }] : [])];
      chrome.scripting.executeScript = async () => [{ result: address, documentId: 'one' }];
      chrome.tabs.sendMessage = async (_tab, command, { documentId }) => {
        if (documentId !== 'one') throw Error('Crossed browser document');
        if (command.action === 'ping') return { ok: true };
        const message = { type: 'web-sessions:pressing', address, sessionId: 'one', inputId: 'input' };
        outcomes.push(await channel.receive(message, { ...target, documentId: 'another' }));
        outcomes.push(await channel.receive({ ...message, sessionId: 'another' }, target));
        outcomes.push(await channel.receive({ ...message, inputId: 'another' }, target));
        duplicate = true;
        outcomes.push(await channel.receive(message, target));
        duplicate = false;
        outcomes.push(await channel.receive(message, target));
        return { inputId: 'input', disposition: 'applied' };
      };
      const port = channel.port({ binding: async () => ({ sessionId: 'one', address, recipe: '{}' }) });
      await port.send(target, { id: 'one', address }, { inputId: 'input' }, new AbortController().signal, async () => ++presses === 1);
      return JSON.stringify({ outcomes, presses });
    };` }, bundle: true, format: 'iife', write: false });
  const reported = await runInNewContext(`${outputFiles[0].text}\nglobalThis.run()`, {
    AbortController, URL, chrome: { tabs: {}, scripting: {}, permissions: { contains: async () => true },
      storage: { local: { get: async () => ({ grants: { 'https://copilot.cloud.microsoft/*': Date.now() + 60_000 } }) } } },
    navigator: { language: 'en-US', locks: { request: (_name, run) => run() } },
  });
  assert.deepEqual(JSON.parse(reported), { outcomes: [false, false, false, false, true], presses: 1 });
});

test('follow ignores a stale watch and ends when its tab moves without another page event', async () => {
  const { outputFiles } = await esbuild.build({ stdin: { resolveDir: process.cwd(), contents: `
    import { createPageChannel } from './src/worker/channel.ts';
    globalThis.run = async () => {
      const address = 'https://copilot.cloud.microsoft/chat/synthetic';
      const target = { tabId: 42, address, documentId: 'one' };
      const channel = createPageChannel();
      const port = channel.port({ binding: async () => ({ sessionId: 'one', address, recipe: '{}' }) });
      chrome.tabs.sendMessage = async () => ({ ok: true });
      chrome.tabs.get = async () => ({ url: address + '-moved' });
      const watch = port.follow(target, { id: 'one' }, 'cursor', new AbortController().signal);
      const next = watch.next();
      await ready;
      const accepted = await channel.receive({ type: 'web-sessions:session-event', address, sessionId: 'one',
        watchId: 'old', event: { type: 'content_delta', data: { delta: 'stale' } } }, target);
      heartbeat();
      const event = await next;
      await watch.next();
      return JSON.stringify({ accepted, event });
    };` }, bundle: true, format: 'iife', write: false });
  const result = await runInNewContext(`let heartbeat;
    const ready = new Promise(resolve => { globalThis.setInterval = callback => { heartbeat = callback; resolve(); }; });
    ${outputFiles[0].text}\nglobalThis.run()`, {
    AbortController, chrome: { tabs: {} }, crypto: { randomUUID: () => 'current' }, clearInterval() {},
    navigator: { language: 'en-US', locks: { request: (_name, run) => run() } },
  });
  assert.deepEqual(JSON.parse(result), {
    accepted: false, event: { done: false, value: { type: 'refused', data: { reason: 'wrong_session' } } },
  });
});
