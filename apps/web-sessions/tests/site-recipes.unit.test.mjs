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
