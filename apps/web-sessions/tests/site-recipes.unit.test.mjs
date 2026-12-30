import assert from 'node:assert/strict';
import { test } from 'node:test';
import { onPage } from './page-fixture.mjs';

test('ChatGPT reads the full answer with sibling code and rejects a local conversation', async () => {
  const result = await onPage(`<article data-message-author-role="user"><span data-user-message-bubble="true">Ask</span></article>
    <article data-talvt-turn-state="complete"><div data-message-author-role="assistant">
    <div data-chatgpt-assistant-response data-final-response><p>Answer</p></div><pre><code>x = 1;</code></pre>
    </div></article><textarea id="prompt-textarea"></textarea><button data-testid="send-button">Send</button>`,
  ['sites/presets', 'page/reader'], () => {
    document.querySelectorAll('*').forEach(node => { node.getClientRects = () => [{}]; });
    const recipe = fixture.presetRecipe('chatgpt-web', '/c/visible-id');
    return JSON.stringify({ turns: fixture.readTurns(document, recipe.selectors), quiet: recipe.quietMs,
      max: recipe.maxChars, acceptsLocal: !!fixture.presetRecipe('chatgpt-web', '/c/local-example') });
  });
  const { turns, quiet, max, acceptsLocal } = JSON.parse(result);
  assert.equal(turns.length, 2);
  assert.match(turns[1].text, /Answer[\s\S]*```\nx = 1;\n```/);
  assert.equal(turns[1].state, 'complete');
  assert.equal(quiet, 20_000);
  assert.equal(max, 200_000);
  assert.equal(acceptsLocal, false);
});

test('Gemini reads the model response and distinguishes sign-in from a tool label', async () => {
  const result = await onPage(`<user-query><div data-test-id="user-query">Ask</div></user-query>
    <model-response><div data-test-id="model-response"><p>Answer</p></div><pre><code>x = 1;</code></pre></model-response>`,
  ['sites/presets', 'sites/recipe', 'page/reader'], () => {
    document.querySelectorAll('*').forEach(node => { node.getClientRects = () => [{}]; });
    const recipe = fixture.presetRecipe('gemini-web', '/u/2/app/abcdef012345');
    return JSON.stringify({ turns: fixture.readTurns(document, recipe.selectors), quiet: recipe.quietMs,
      max: recipe.maxChars, plain: !!fixture.presetRecipe('gemini-web', '/app/abcdef012345'),
      invalid: !!fixture.presetRecipe('gemini-web', '/u/me/app/abcdef012345'),
      notices: ['Connexion', 'Connexion à YouTube effectuée'].map(text => fixture.noticeReason(recipe, [text], true)) });
  });
  const { turns, quiet, max, plain, invalid, notices } = JSON.parse(result);
  assert.equal(turns.length, 2);
  assert.match(turns[1].text, /Answer[\s\S]*```\nx = 1;\n```/);
  assert.equal(quiet, 45_000);
  assert.equal(max, 30_000);
  assert.equal(plain, true);
  assert.equal(invalid, false);
  assert.deepEqual(notices, ['signin', null]);
});

test('Claude and Vibe have no bundled selectors and only teach on conversation paths', async () => {
  const result = await onPage('', ['sites/presets'], () => JSON.stringify(['claude-web', 'vibe-web'].map(site => ({
    preset: !!fixture.presetRecipe(site, '/chat/synthetic'),
    taught: fixture.teachingPath(site, '/chat/synthetic'),
    code: fixture.teachingPath(site, '/code'),
  }))));
  assert.deepEqual(JSON.parse(result), Array.from({ length: 2 }, () => ({ preset: false, taught: '/chat/<id>' })));
});

for (const site of ['chatgpt-web', 'gemini-web']) {
  const chatgpt = site === 'chatgpt-web';
  const editor = chatgpt ? '<div id="prompt-textarea" contenteditable="true"></div>'
    : '<rich-textarea><div class="ql-editor" contenteditable="true"></div></rich-textarea>';
  const send = chatgpt ? '<button data-testid="send-button">Send</button>' : '<button aria-label="Send message">Send</button>';
  test(`${site} types in its rich composer, checks the readback and presses once`, async () => {
    const result = await onPage(`<main data-site="${site}">${editor}${send}</main>`, ['sites/presets', 'page/main'], async () => {
      const main = document.querySelector('main');
      const site = main.dataset.site;
      const chatgpt = site === 'chatgpt-web';
      const path = chatgpt ? '/c/synthetic' : '/app/abcdef012345';
      history.replaceState(null, '', path);
      const recipe = fixture.presetRecipe(site, path);
      const box = main.querySelector('[contenteditable]');
      Object.defineProperty(box, 'isContentEditable', { value: true });
      const order = [];
      document.execCommand = (action, _ui, value) => {
        order.push(action);
        if (chatgpt) box.textContent = value.replace(/^(\d+)\. /, '$1 ');
        return chatgpt;
      };
      window.DataTransfer = class {
        setData(_format, value) { this.value = value; }
        getData() { return this.value; }
      };
      window.ClipboardEvent = class extends Event {
        constructor(type, options) { super(type, options); this.clipboardData = options.clipboardData; }
      };
      box.addEventListener('paste', event => {
        order.push('paste');
        box.textContent = event.clipboardData.getData('text/plain');
      });
      main.querySelector('button').onclick = () => {
        order.push('click');
        const turn = document.createElement(chatgpt ? 'p' : 'user-query');
        if (chatgpt) turn.dataset.messageAuthorRole = 'user';
        turn.textContent = box.textContent;
        main.append(turn);
      };
      let receive;
      const runtime = { id: 'ours', async sendMessage(message) {
        if (message.type === 'web-sessions:pressing') order.push('pressing');
        return { allowed: true };
      }, onMessage: { addListener(listener) { receive = listener; } } };
      await fixture.installSessionPage(document, runtime, () => site);
      const binding = { sessionId: 'synthetic', address: document.URL, recipe: JSON.stringify(recipe) };
      const request = { inputId: 'input', text: chatgpt ? '1. List the animals' : 'List the animals' };
      const delivery = await new Promise(resolve => receive({ type: 'web-sessions:page', action: 'send', binding, request },
        { id: 'ours' }, resolve));
      return JSON.stringify({ order, disposition: delivery.disposition, turn: main.lastElementChild.textContent });
    });
    assert.deepEqual(JSON.parse(result), {
      order: chatgpt ? ['insertText', 'pressing', 'click'] : ['insertText', 'paste', 'pressing', 'click'],
      disposition: 'applied', turn: chatgpt ? '1 List the animals' : 'List the animals',
    });
  });
}

for (const site of ['copilot-web', 'claude-web', 'vibe-web']) {
  test(`${site} can read, send once and stop using selectors chosen on a synthetic page`, async () => {
    const result = await onPage(`<main data-site="${site}"><p class="question">First question</p>
      <p class="answer">First answer</p><textarea></textarea><button class="send">Send</button></main>`,
    ['sites/presets', 'page/main'], async () => {
      const main = document.querySelector('main');
      const provider = main.dataset.site;
      const path = fixture.teachingPath(provider, location.pathname);
      const recipe = JSON.stringify({ v: 1, provider, revision: 1, path, quietMs: 45_000, maxChars: 30_000,
        selectors: { composer: 'textarea', send: '.send', stop: '.stop', user: '.question', assistant: '.answer' }, labels: {} });
      const binding = { sessionId: 'synthetic', address: document.URL, recipe, taught: true,
        firstQuestion: provider === 'copilot-web' ? 'First question' : undefined };
      const order = [];
      main.querySelector('button').onclick = () => {
        order.push('click');
        const turn = document.createElement('p');
        turn.className = 'question';
        turn.textContent = main.querySelector('textarea').value;
        const stop = document.createElement('button');
        stop.className = 'stop';
        stop.onclick = () => { order.push('stop'); stop.remove(); };
        main.append(turn, stop);
      };
      let receive;
      const runtime = { id: 'ours', async sendMessage(message) {
        if (message.type === 'web-sessions:pressing') order.push('pressing');
        return { allowed: true };
      }, onMessage: { addListener(listener) { receive = listener; } } };
      await fixture.installSessionPage(document, runtime, () => provider);
      const call = (action, request) => new Promise(resolve => receive({ type: 'web-sessions:page', action, binding, request },
        { id: 'ours' }, resolve));
      const read = await call('read');
      const delivery = await call('send', { inputId: 'one', text: 'Second question' });
      const stopped = await call('stop');
      return JSON.stringify({ turns: read.turns.length, disposition: delivery.disposition, stopped, order });
    });
    assert.deepEqual(JSON.parse(result), {
      turns: 2, disposition: 'applied', stopped: 'stopped', order: ['pressing', 'click', 'stop'],
    });
  });
}
