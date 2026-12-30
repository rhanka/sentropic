import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import ts from 'typescript';
import { plainScreen, type PlainAction } from '../server/v1/plain-screens.ts';

test('the process modules contain no visible phrases or markup', async () => {
  const inspect = (node: ts.Node) => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) {
      assert.doesNotMatch(node.text, /<\/?[a-z!]|\p{L}[’'-]?\s+\p{L}/iu, node.getSourceFile().fileName);
    }
    ts.forEachChild(node, inspect);
  };
  for (const file of ['visibility-page.ts', 'delete-page.ts', 'public-root.ts']) {
    const source = await readFile(new URL(`../server/v1/${file}`, import.meta.url), 'utf8');
    inspect(ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true));
  }
});

test('every button and button link has an icon and at most 15 characters in French and English', async () => {
  const targets = {
    publish: { post: '?to=neutral' }, close: { post: '?to=private' }, cancel: { href: '?to=private' },
    view: { href: '/' }, retry: { post: '?to=neutral' }, refresh: { href: '?to=neutral' },
    block: { post: '?to=block' }, unblock: { post: '?to=unblock' }, accept: { post: '?to=accept' },
    refuse: { post: '?to=refuse' }, lift: { post: '?to=lift' }, switch: { href: '/auth/login' },
    my_pages: { href: '/' }, sign_in: { href: '/auth/login' }, delete: { post: null },
  } satisfies Record<PlainAction['code'], Omit<Extract<PlainAction, { post: unknown }>, 'code'> | { href: string }>;
  const codes = Object.keys(targets) as (keyof typeof targets)[];
  const actions: PlainAction[] = codes.map((code) => ({ code, ...targets[code] }));
  for (const lang of ['fr', 'en']) {
    const html = await plainScreen(lang, 'open', { actions }).text();
    const buttons = [...html.matchAll(/<(button|a\b[^>]*class="plain-button[^"]*")>(.*?)<\/(?:button|a)>/g)];
    assert.equal(buttons.length, actions.length);
    for (const [, , contents] of buttons) {
      const label = /^<svg\b[^>]*>.*?<\/svg>([^<]+)$/.exec(contents)?.[1];
      assert.ok(label, contents);
      assert.ok([...label].length <= 15, `${lang}: ${label}`);
    }
  }
});

test('plain confirmations put text-only Confirm before Cancel in both languages', async () => {
  const actions: PlainAction[] = [{ code: 'delete', post: null }, { code: 'cancel', href: '/' }];
  for (const [lang, confirm, cancel] of [['fr', 'Valider', 'Annuler'], ['en', 'Confirm', 'Cancel']]) {
    const html = await plainScreen(lang, 'delete', { actions }).text();
    assert.ok(html.includes(`<button>${confirm}</button></form><a href="/" class="plain-button secondary" autofocus>${cancel}</a>`));
  }
});

test('the public root page reports a page in tu form', async () => {
  const html = await plainScreen('fr', 'public_root', { contact: 'abuse@example.com' }).text();
  assert.ok(html.includes('envoie son lien à'));
  assert.ok(!html.includes('envoyez'));
});
