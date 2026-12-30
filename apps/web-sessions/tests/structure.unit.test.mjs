import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const require = createRequire(import.meta.url);
const { transform } = require(process.env.ESBUILD_MODULE || 'esbuild');

test('structure keeps approved UI markers and drops private values and unknown names', async () => {
  const { code } = await transform(await readFile('src/page/structure.ts', 'utf8'), { loader: 'ts', format: 'cjs' });
  const origin = 'https://copilot.cloud.microsoft';
  const element = (localName, attrs = {}, text = '', classList = [], parentElement = null) => ({
    localName, classList, parentElement, textContent: text,
    getAttribute: key => attrs[key] ?? null, getAttributeNames: () => Object.keys(attrs),
    childNodes: text ? [{ nodeType: 3, nodeValue: text }] : [],
  });
  const body = element('main');
  const nodes = [body, element('button', {}, 'Send', [], body),
    element('button', { 'aria-label': 'Send PrivateName' }, 'PrivateText 456789', ['button', 'PrivateClass'], body),
    element('a', { href: 'https://private.example', 'data-private': 'PrivateValue', title: 'PrivateTitle' }),
    element('iframe', { src: 'https://private.example/PrivateFrame' }),
    element('iframe', { src: `${origin}/PrivateFrame` }), element('private-tag', { role: 'PrivateRole' })];
  const module = { exports: {} };
  runInNewContext(code, { module, URL, location: new URL(`${origin}/chat/456789?title=PrivateTitle`),
    document: { getElementsByTagName: () => nodes } });
  const page = module.exports.pageStructure(origin, [origin]);
  const serialized = JSON.stringify(page);
  assert.doesNotMatch(serialized, /private|456789/i);
  assert.equal(page.path, '/chat/<id>');
  assert.equal(page.elements[1].label, 'Send');
  assert.equal(page.elements[2].parent, 0);
  assert.equal(page.elements[2].textLength, 'PrivateText 456789'.length);
  assert.equal(page.elements[3].unknownAttributes, 1);
  assert.equal(page.elements[4].frame, 'other');
  assert.equal(page.elements[5].frame, origin);
  assert.equal(module.exports.pageStructure('https://example.com', [origin]), null);
});
