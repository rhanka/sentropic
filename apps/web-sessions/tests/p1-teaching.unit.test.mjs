import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const require = createRequire(import.meta.url);
const esbuild = require(process.env.ESBUILD_MODULE || 'esbuild');

test('teaching accepts only the pending document and the five validated markers', async () => {
  const { outputFiles } = await esbuild.build({ stdin: { resolveDir: process.cwd(), contents: `
    import { createTeaching, readCopilotRecipe } from './src/worker/recipes.ts';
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
      const saved = await readCopilotRecipe(pattern);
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
