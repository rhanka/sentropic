import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const require = createRequire(import.meta.url);
const esbuild = require(process.env.ESBUILD_MODULE || 'esbuild');

test('teaching accepts only the pending document and the five validated markers', async () => {
  const { outputFiles } = await esbuild.build({ stdin: { resolveDir: process.cwd(), contents: `
    import { createTeaching, readRecipe } from './src/worker/recipes.ts';
    globalThis.run = async () => {
      const { createState } = globalThis;
      const target = { tabId: 5, address: 'https://copilot.cloud.microsoft/', documentId: 'original' };
      const pattern = target.address + '*';
      chrome.storage.local = createState({ p0: { origin: pattern, expiresAt: Date.now() + 60_000 } });
      chrome.storage.session = createState();
      let command;
      const teaching = createTeaching({
        command: async (_, next) => { command = next; return { ok: true }; },
        targetForTab: async () => target,
      });
      const selectors = { composer: 'textarea', send: '.send', user: '.question', assistant: '.answer', stop: '.stop' };
      const message = () => ({ requestId: command.requestId, address: target.address, selectors });
      await teaching.start(target, {});
      const wrongDocument = await teaching.receive(message(), { ...target, documentId: 'another' });
      const wrongRequest = await teaching.receive({ ...message(), requestId: 'another' }, target);
      const invalid = await teaching.receive({ ...message(), selectors: { ...selectors, notice: 'img[src]' } }, target);
      await teaching.start(target, {});
      const accepted = await teaching.receive(message(), target);
      const saved = await readRecipe(pattern);
      const repeat = await teaching.receive(message(), target);
      return JSON.stringify({ wrongDocument, wrongRequest, invalid, accepted, repeat, taught: saved.taught,
        selectors: JSON.parse(saved.source).selectors });
    };` }, bundle: true, format: 'iife', write: false });
  const result = await runInNewContext(`${outputFiles[0].text}\nglobalThis.run()`, {
    TextEncoder, URL, chrome: { storage: {}, permissions: { contains: async () => true } },
    crypto: { randomUUID: () => 'pending' }, navigator: { locks: { request: (_name, run) => run() } },
    createState: (state = {}) => ({
      get: async key => ({ [key]: state[key] }), set: async items => Object.assign(state, items),
      remove: async key => { delete state[key]; },
    }),
  });
  assert.deepEqual(JSON.parse(result), {
    wrongDocument: false, wrongRequest: false, invalid: false, accepted: true, repeat: false, taught: true,
    selectors: { composer: 'textarea', send: '.send', user: '.question', assistant: '.answer', stop: '.stop' },
  });
});

test('adding an addressless chat rechecks the approved question and refuses a credential URL', async () => {
  const { outputFiles } = await esbuild.build({ stdin: { resolveDir: process.cwd(), contents: `
    import { webSessions } from './src/worker/sessions.ts';
    import { authorizedPanel } from './src/worker/panel.ts';
    globalThis.run = async () => {
      const target = { tabId: 5, address: 'https://copilot.cloud.microsoft/', documentId: 'original' };
      const pattern = target.address + '*';
      const source = JSON.stringify({ v: 1, provider: 'copilot-web', revision: 1, path: '/', quietMs: 45_000,
        maxChars: 30_000, labels: {}, selectors: { composer: 'textarea', send: '.send', user: '.q', assistant: '.a', stop: '.stop' } });
      const data = { p0: { origin: pattern, expiresAt: Date.now() + 60_000 }, recipes: { [pattern]: { source, taught: true } } };
      chrome.storage.local = { get: async key => ({ [key]: data[key] }) };
      chrome.tabs = { get: async () => ({ active: true, url: target.address + '#access_token=dummy' }) };
      const stored = [];
      let question = 'Approved question';
      let key = 'original-question';
      const channel = { targetForTab: async () => target, locate: async () => target,
        command: async () => ({ firstQuestion: question, firstQuestionKey: key }) };
      const sessions = webSessions(channel, { list: async () => [], add: async (record, firstQuestion, firstQuestionKey) => {
        stored.push({ address: record.address, firstQuestion, firstQuestionKey });
      } });
      const approval = await sessions.identify(target);
      const fields = { account: 'Owner', accountKind: 'work', name: 'Chat' };
      question = 'Different question';
      const moved = await sessions.add(approval, fields).catch(error => error.message);
      question = approval.firstQuestion;
      key = 'another-question';
      const replaced = await sessions.add(approval, fields).catch(error => error.message);
      key = approval.firstQuestionKey;
      await sessions.add(approval, fields);
      const credential = await sessions.target(5).catch(error => error.message);
      const forgedPanel = authorizedPanel({ id: 'ours', url: target.address, frameId: 0 }, 'ours');
      const actualPanel = authorizedPanel({ id: 'ours', url: 'chrome-extension://ours/panel.html' }, 'ours');
      return JSON.stringify({ moved, replaced, stored, credential, forgedPanel, actualPanel });
    };` }, bundle: true, format: 'iife', write: false });
  const result = await runInNewContext(`${outputFiles[0].text}\nglobalThis.run()`, {
    TextEncoder, URL, URLSearchParams, chrome: { storage: {}, permissions: { contains: async () => true } },
    crypto: { randomUUID: () => 'saved' }, navigator: { locks: { request: (_name, run) => run() } },
  });
  assert.deepEqual(JSON.parse(result), {
    moved: 'wrong_session', replaced: 'wrong_session',
    stored: [{ address: 'https://copilot.cloud.microsoft/', firstQuestion: 'Approved question', firstQuestionKey: 'original-question' }],
    credential: 'site_off', forgedPanel: false, actualPanel: true,
  });
});
