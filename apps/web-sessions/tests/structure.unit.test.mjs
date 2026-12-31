import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const require = createRequire(import.meta.url);
const { transform } = require(process.env.ESBUILD_MODULE || 'esbuild');

test('structure preserves useful identifiers while redacting words found in page content', async () => {
  const { code } = await transform(await readFile('src/page/structure.ts', 'utf8'), { loader: 'ts', format: 'cjs' });
  const origin = 'https://copilot.cloud.microsoft';
  const element = (localName, attrs = {}, text = '', classList = [], parentElement = null) => ({
    localName, classList, parentElement, textContent: text,
    getAttribute: key => attrs[key] ?? null, getAttributeNames: () => Object.keys(attrs),
    childNodes: text ? [{ nodeType: 3, nodeValue: text }] : [],
  });
  const body = element('main');
  const nodes = [body, element('button', { type: 'submit' }, 'Arrêter la génération', ['send-button'], body),
    element('button', { 'aria-label': 'Send PrivateName', 'data-testid': 'chat-Alice', 'data-alice': '', 'data-alicecard': '',
      'aria-live': 'polite', 'aria-busy': 'PrivateName', 'data-variant2': 'PrivateValue',
      'data-message-author-role': 'assistant', legacy: 'PrivateValue' },
    'Alice 456789', ['fai-ChatInput__editor', 'ds-markdown', 'item456789', 'VendorClass', 'siteLinkword',
      'brand-titleword', 'brand-Hintword', 'brand-PrivateName', 'unsafe.class', 'a'.repeat(61), 'record-Combinedtext'], body),
    element('a', { href: 'https://private.example/Linkword', title: 'Hintword' }),
    element('iframe', { src: 'https://private.example/PrivateFrame' }),
    element('iframe', { src: `${origin}/PrivateFrame` }), element('private-tag', { role: 'PrivateRole' }),
    element('div', { 'data-testid': 'send-button-42', contenteditable: 'plaintext-only' }),
    element('p', {}, 'Bonjour, Ada et Andrée, un essai', ['ada-card', 'item-andree', 'cardAda', 'un-card', 'essai-row', 'card-et']),
    element('style', {}, '.fai-ChatInput__editor .VendorClass { color: red }')];
  const module = { exports: {} };
  runInNewContext(code, { module, URL, location: new URL(`${origin}/chat/456789?title=PrivateTitle`),
    document: { title: 'Titleword', body: { innerText: 'Combinedtext' }, getElementsByTagName: () => nodes } });
  const page = module.exports.pageStructure(origin, [origin]);
  const serialized = JSON.stringify(page);
  assert.doesNotMatch(serialized, /PrivateName|PrivateValue|Alice|Linkword|Titleword|Hintword|Combinedtext|456789|unsafe\.class|a{61}/i);
  assert.equal(page.path, '/chat/<id>');
  assert.equal(page.elements[1].label, 'Arrêter la génération');
  assert.equal(page.elements[1].classes[0], 'send-button');
  assert.equal(page.elements[1].values.type, 'submit');
  assert.equal(page.elements[2].parent, 0);
  assert.equal(page.elements[2].textLength, 16);
  assert.deepEqual([...page.elements[2].classes.slice(0, 4)], ['fai-ChatInput__editor', 'ds-markdown', 'item######', 'VendorClass']);
  assert.equal(page.elements[2].classes[4], 'siteLinkword'.length);
  assert.equal(page.elements[2].testId, 'chat-Alice'.length);
  assert.equal(page.elements[2].unknownAttributes, 1);
  assert.ok(page.elements[2].attributes.includes('data-alice'.length));
  assert.ok(page.elements[2].attributes.includes('data-alicecard'.length));
  assert.ok(page.elements[2].attributes.includes('data-variant#'));
  assert.equal(page.elements[2].values['aria-live'], 'polite');
  assert.equal(page.elements[2].values['aria-busy'], undefined);
  assert.equal(page.elements[2].values['data-message-author-role'], 'assistant');
  assert.equal(page.elements[7].testId, 'send-button-##');
  assert.equal(page.elements[7].values.contenteditable, 'plaintext-only');
  assert.deepEqual([...page.elements[8].classes], ['ada-card'.length, 'item-andree'.length, 'cardAda'.length, 'un-card', 'essai-row'.length, 'card-et']);
  assert.equal(page.elements[4].frame, 'other');
  assert.equal(page.elements[5].frame, origin);
  assert.equal(module.exports.pageStructure('https://example.com', [origin]), null);
});
