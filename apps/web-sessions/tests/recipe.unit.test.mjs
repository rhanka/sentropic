import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { onPage } from './page-fixture.mjs';

test('recipe-extra-key-refused at every level and a recipe cannot contain an address', async () => {
  const result = await onPage('', ['sites/recipe'], async () => {
    const valid = { v: 1, provider: 'copilot-web', revision: 1, path: '/chat/<id>',
      selectors: { composer: 'textarea', send: 'button.send', stop: 'button.stop', user: '.user', assistant: '.answer' },
      labels: { signin: ['Sign in', 'Connexion'] }, quietMs: 45000, maxChars: 30000 };
    const rejects = [
      { ...valid, origin: 'https://fixture.invalid' },
      { ...valid, selectors: { ...valid.selectors, extra: '.other' } },
      { ...valid, labels: { ...valid.labels, extra: ['Other'] } },
      { ...valid, path: '//fixture.invalid/chat/<id>' },
      { ...valid, selectors: { ...valid.selectors, send: '[href="https://fixture.invalid"]' } },
      { ...valid, selectors: { ...valid.selectors, send: '[aria-label="bad"' } },
    ].map((recipe) => JSON.stringify(recipe));
    rejects.push(JSON.stringify(valid) + ' '.repeat(8192),
      JSON.stringify({ ...valid, labels: { signin: Array(12).fill('é'.repeat(120)),
        limit: Array(12).fill('é'.repeat(120)), blocked: Array(12).fill('é'.repeat(120)) } }));
    const refused = rejects.map((source) => {
      try { fixture.parseRecipe(source, document); return false; } catch { return true; }
    });
    const source = JSON.stringify(valid);
    const { recipe, fingerprint } = await fixture.inspectRecipe(source, document);
    return JSON.stringify({ refused, matches: fixture.matchesRecipePath(recipe, '/chat/abc_123'),
      crossed: fixture.matchesRecipePath(recipe, '/other/abc'), nested: fixture.matchesRecipePath(recipe, '/chat/a/b'),
      notice: fixture.noticeReason(recipe, ['CONNEXION  requise']), fingerprint, source });
  });
  const { fingerprint, source, ...checks } = JSON.parse(result);
  assert.deepEqual(checks, { refused: Array(8).fill(true), matches: true, crossed: false, nested: false, notice: 'signin' });
  assert.equal(fingerprint, createHash('sha256').update(source).digest('hex').slice(0, 16));
});

test('recipes refuse selectors shared by two controls, including optional selectors', async () => {
  const rejected = await onPage('', ['sites/recipe'], () => {
    const recipe = { v: 1, provider: 'copilot-web', revision: 1, path: '/', labels: {}, quietMs: 45_000, maxChars: 30_000,
      selectors: { composer: 'textarea', send: '.send', stop: '.stop', user: '.user', assistant: '.answer' } };
    return [{ stop: '.send' }, { final: ' .answer ' }].map(duplicate => {
      try {
        fixture.parseRecipe(JSON.stringify({ ...recipe, selectors: { ...recipe.selectors, ...duplicate } }), document);
        return false;
      } catch (error) { return error.message === 'invalid_recipe'; }
    }).every(Boolean);
  });
  assert.equal(rejected, true);
});
