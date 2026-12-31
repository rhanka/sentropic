import assert from 'node:assert/strict';
import { test } from 'node:test';
import { onPage } from './page-fixture.mjs';

test('a sleeping tab neither blocks its live twin nor gets scripted', async () => {
  const result = await onPage('', ['worker/channel', 'panel/client'], async () => {
    const address = 'https://chatgpt.com/c/synthetic';
    const sleeping = { id: 2, url: address, discarded: true };
    let tabs = [{ id: 1, url: address }, sleeping];
    chrome.tabs = { query: async () => tabs };
    chrome.scripting = { executeScript: async ({ target }) => {
      if (target.tabId === sleeping.id) throw Error('Sleeping tab must not be scripted');
      return [{ result: address, documentId: 'live' }];
    } };
    const channel = fixture.createPageChannel();
    const live = await channel.locate({ address });
    tabs = [sleeping];
    return [live.tabId, fixture.reasonText(await channel.locate({ address }))];
  }, () => {
    Object.defineProperty(navigator, 'language', { value: 'fr-FR' });
    window.chrome = { permissions: { contains: async () => true }, storage: { local: { get: async () => ({
      grants: { 'https://chatgpt.com/*': Date.now() + 60_000 },
    }) } } };
  });
  assert.deepEqual(Array.from(result), [1, 'Ouvrez l’onglet de cette conversation.']);
});

test('adding or teaching an unsaved conversation explains that a first message is needed', async () => {
  const result = await onPage('', ['worker/sessions', 'worker/recipes', 'panel/client'], async () => {
    const channel = { command: async () => { throw Error('unexpected_page_command'); } };
    const sessions = fixture.webSessions(channel, {});
    const teaching = fixture.createTeaching(channel);
    const messages = [];
    for (const address of ['https://chatgpt.com/', 'https://chatgpt.com/c/local-draft', 'https://gemini.google.com/app',
      'https://claude.ai/new', 'https://chat.mistral.ai/']) {
      const target = { address, documentId: 'document', tabId: 7 };
      messages.push(await sessions.identify(target).catch(fixture.reasonText), await teaching.start(target, {}).catch(fixture.reasonText));
    }
    return Array.from(new Set(messages));
  }, () => {
    Object.defineProperty(navigator, 'language', { value: 'fr-FR' });
    Object.defineProperty(navigator, 'locks', { value: { request: (_name, run) => run() } });
    window.chrome = { permissions: { contains: async () => true }, storage: { local: { get: async () => ({
      grants: Object.fromEntries(['chatgpt.com', 'gemini.google.com', 'claude.ai', 'chat.mistral.ai']
        .map(host => [`https://${host}/*`, Date.now() + 60_000])),
    }) } } };
  });
  assert.deepEqual(Array.from(result), ["Envoyez d'abord un message dans cette conversation."]);
});

test('a taught session identifies the first question and rejects an addressless conversation change', async () => {
  const result = await onPage('<main><p class="question">First question</p><p class="answer">Answer</p></main>',
    ['page/main'], async () => {
      let receive;
      const runtime = { id: 'ours', sendMessage: async () => ({ allowed: true }),
        onMessage: { addListener: listener => { receive = listener; } } };
      await fixture.installSessionPage(document, runtime, () => 'copilot-web');
      document.querySelectorAll('p').forEach(element => { element.getClientRects = () => [{}]; });
      const recipe = JSON.stringify({ v: 1, provider: 'copilot-web', path: '/', revision: 1,
        selectors: { composer: 'textarea', send: 'button.send', stop: 'button.stop', user: '.question', assistant: '.answer' },
        labels: {}, quietMs: 45_000, maxChars: 30_000 });
      const call = (action, identity) => new Promise(resolve => receive({ type: 'web-sessions:page', action,
        binding: { sessionId: 'test', address: document.URL, recipe, taught: true, ...identity } }, { id: 'ours' }, resolve));
      const identified = await call('identify');
      const withoutApproval = await call('read');
      const withApproval = await call('read', identified);
      document.querySelector('.question').textContent = 'Different question';
      const moved = await call('read', identified);
      return { firstQuestion: identified.firstQuestion, withoutApproval, turns: withApproval.turns?.length, moved };
    });
  assert.deepEqual(JSON.parse(JSON.stringify(result)), {
    firstQuestion: 'First question', withoutApproval: { reason: 'wrong_session' }, turns: 2,
    moved: { reason: 'wrong_session' },
  });
});

test('an addressless twin needs an explicit relink and a single matching tab', async () => {
  const result = await onPage('<p class="question">Shared opener</p><p class="answer">Saved answer.</p><textarea></textarea><button>Send</button>',
    ['page/main', 'worker/sessions'], async () => {
      const address = 'https://copilot.cloud.microsoft/';
      const pattern = address + '*';
      const target = { address, documentId: 'same-document', tabId: 7 };
      let tabs = [{ id: 7, url: address, active: true }];
      chrome.tabs = { get: async () => tabs[0], query: async () => tabs };
      Object.defineProperty(document, 'URL', { value: address });
      for (const element of document.body.children) element.getClientRects = () => [{}];
      const source = JSON.stringify({ v: 1, provider: 'copilot-web', path: '/', revision: 1,
        selectors: { composer: 'textarea', send: 'button', stop: '.stop', user: '.question', assistant: '.answer' },
        labels: {}, quietMs: 45_000, maxChars: 30_000 });
      chrome.storage.local.get = async key => key === 'recipes' ? { recipes: { [pattern]: { source, taught: true } } }
        : { grants: { [pattern]: Date.now() + 60_000 } };
      let receive;
      let presses = 0;
      await fixture.installSessionPage(document, {
        id: 'ours', sendMessage: async ({ type }) => ({ allowed: !type.endsWith(':pressing') || ++presses === 0 }),
        onMessage: { addListener: listener => { receive = listener; } },
      }, () => 'copilot-web');
      const channel = { locate: async () => target, targetForTab: async tabId => {
        if (tabId !== target.tabId) throw Error('wrong_session');
        return target;
      },
        command: (_target, command) => new Promise(resolve => receive(command, { id: 'ours' }, resolve)) };
      const rows = new Map();
      const sessions = fixture.webSessions(channel, {
        get: async id => rows.get(id), list: async () => [...rows.values()].map(row => row.record),
        add: async (record, firstQuestion, firstQuestionKey) => rows.set(record.id, { record, firstQuestion, firstQuestionKey }),
        rebind: async (id, address, firstQuestionKey) => {
          const row = rows.get(id);
          row.record = { ...row.record, address };
          row.firstQuestionKey = firstQuestionKey;
          return row.record;
        },
      });
      const fields = { name: 'Original', account: 'Test', accountKind: 'personal' };
      const record = await sessions.add(await sessions.identify(target), fields);
      rows.get(record.id).page = { turns: [{ role: 'assistant', text: 'Saved answer.' }] };
      const old = document.querySelector('.question');
      const twin = old.cloneNode(true);
      twin.getClientRects = () => [{}];
      old.replaceWith(twin);
      const duplicate = await sessions.add(await sessions.identify(target), fields).then(() => 'added', error => error.message);
      const delivery = await channel.command(target, { type: 'web-sessions:page', action: 'send',
        binding: await sessions.options.binding(record), request: { inputId: 'send', text: 'Only for the original' } });
      const lost = await sessions.bindingLost(record.id);
      tabs.push({ id: 8, url: address, active: false });
      const ambiguous = await sessions.previewRelink(record.id, 7).then(() => 'offered', error => error.message);
      tabs.pop();
      tabs.push({ id: 8, url: address, active: false, discarded: true });
      const sleepingTwin = await sessions.previewRelink(record.id, 7).then(() => 'offered', error => error.message);
      tabs.pop();
      tabs.push({ id: 8, url: address + '?other', active: false });
      const doubt = await sessions.previewRelink(record.id, 7).then(() => 'offered', error => error.message);
      tabs.pop();
      rows.set('other', { record: { ...record, id: 'other', address: address + '?other' }, firstQuestion: 'Shared opener' });
      const refused = await sessions.previewRelink(record.id, 7).then(() => 'offered', error => error.message);
      rows.delete('other');
      const answer = document.querySelector('.answer');
      answer.textContent = 'The twin answer.';
      const mismatch = await sessions.previewRelink(record.id, 7);
      answer.textContent = 'Saved answer.';
      const preview = await sessions.previewRelink(record.id, 7);
      if (preview.name !== 'Original' || preview.savedAnswer !== 'Saved answer.' || preview.tabAnswer !== 'Saved answer.') {
        throw Error('Relink must identify the named conversation and both answers');
      }
      const linked = await sessions.rebind(record.id, preview);
      const page = await channel.command(target, { type: 'web-sessions:page', action: 'read',
        binding: await sessions.options.binding(linked) });
      return { duplicate, delivery, lost, ambiguous, sleepingTwin, doubt, refused, mismatch: mismatch.reason,
        sameId: linked.id === record.id, turns: page.turns?.length,
        presses, draft: document.querySelector('textarea').value, records: rows.size };
    }, () => {
      window.chrome = { storage: { local: {}, onChanged: { addListener() {} } },
        permissions: { contains: async () => true } };
      Object.defineProperty(navigator, 'locks', { value: { request: (_name, run) => run() } });
    });
  assert.deepEqual(JSON.parse(JSON.stringify(result)), {
    duplicate: 'first_question_bound', delivery: { reason: 'first_question_bound' }, lost: true, ambiguous: 'ambiguous',
    sleepingTwin: 'offered', doubt: 'relink_tab_unknown', refused: 'relink_duplicate', mismatch: 'relink_answer_missing',
    sameId: true, turns: 2, presses: 0, draft: '', records: 1,
  });
});
