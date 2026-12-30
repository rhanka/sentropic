import assert from 'node:assert/strict';
import { findPackageJSON, registerHooks } from 'node:module';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { MarkdownPart } from '../src/ui/chat/markdown.ts';
import { letterAt, lineOf } from '../src/ui/ds/reading.ts';

// The package's public entry also imports Svelte components, which Node cannot load.
const streamdown = findPackageJSON('svelte-streamdown', import.meta.url)!;
const lexer = new URL('./dist/marked/index.js', pathToFileURL(streamdown)).href;
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(specifier === 'svelte-streamdown' ? lexer : specifier, context);
  },
});
const markdown = await import('../src/ui/chat/markdown.ts');
const { markdownStream } = await import('../src/ui/chat/markdown-stream.ts');
const { markdownParts, markdownUrl } = markdown;
hooks.deregister();

function runsOf(parts: MarkdownPart[]): MarkdownPart['runs'] {
  return parts.flatMap(part => [...part.runs, ...runsOf(part.children)]);
}

test('links and images require a visible label', () => {
  const base = 'https://remote.example.org/';
  const raw = '[](https://example.org) ![](https://example.org/a.png) [**Read**](/read) ![Map](/map.png)';
  const links = markdownParts(raw)[0].children.filter(part => ['image', 'link'].includes(part.token.type));
  assert.deepEqual(links.map(part => markdown.markdownHref(part, base)), [
    undefined, undefined, `${base}read`, `${base}map.png`,
  ]);
});

test('links defined shortcut references and leaves undefined references readable', () => {
  const raw = '[Read Me] [missing] [guide], [manual][guide] and [guide][] [**bold**]\n\n'
    + '[read me]: /read?x=1&amp;y=2\n[guide]: /guide\n[**bold**]: /bold\n';
  const parts = markdownParts(raw);
  const base = 'https://remote.example.org/';
  const linksOf = (items: MarkdownPart[]): MarkdownPart[] => items.flatMap(part => (
    part.token.type === 'link' ? [part] : linksOf(part.children)
  ));
  const links = linksOf(parts);
  assert.deepEqual(links.map(part => markdown.markdownHref(part, base)), [
    `${base}read?x=1&y=2`, `${base}guide`, `${base}guide`, `${base}guide`, `${base}bold`,
  ]);
  assert.equal(runsOf([parts[0]]).map(run => run.text).join(''), 'Read Me [missing] guide, manual and guide bold');
  assert.equal(runsOf([links[0]])[0].offset, 1);
  assert.equal(links[4].children[0].token.type, 'strong');
  assert.equal(runsOf([links[4]])[0].offset, raw.indexOf('bold'));
});

test('retains reading offsets through escaped table pipes', () => {
  const raw = '| left | right |\r\n| --- | --- |\r\n| A \\| B | after |';
  const runs = runsOf(markdownParts(raw));
  assert.deepEqual(runs.slice(2), [
    { text: 'A ', offset: raw.indexOf('A ') },
    { text: '|', offset: raw.indexOf('\\|'), sourceLength: 2 },
    { text: ' B', offset: raw.indexOf(' B') },
    { text: 'after', offset: raw.indexOf('after') },
  ]);
});

test('approximates reading offsets when rendered text has no verbatim source match', () => {
  const runs = runsOf(markdownParts('example', () => [{ type: 'text', text: 'sample', raw: 'example' }]));
  assert.deepEqual(runs, [{ text: 'sample', offset: 0 }]);
});

test('falls back to plain text', () => {
  const raw = '**draft**';
  const parts = markdownParts(raw, () => { throw new Error('Unavailable'); });
  assert.deepEqual(parts.map(part => part.runs), [[{ text: raw, offset: 0 }]]);
});

test('decodes visible entities and keeps their source positions', () => {
  const raw = '# Fish &amp; Chips\r\n\r\nPay &#8364;5 and &trade;. `&amp;`';
  const runs = runsOf(markdownParts(raw));
  assert.equal(runs.map(run => run.text).join(''), 'Fish & ChipsPay €5 and ™. &amp;');
  for (const [text, source] of [['&', '&amp;'], ['€', '&#8364;'], ['™', '&trade;'], ['5 and ', '5 and ']]) {
    const run = runs.find(run => run.text === text);
    assert.equal(run?.offset, raw.indexOf(source));
    assert.equal(run?.sourceLength ?? run?.text.length, source.length);
  }
});

test('reading positions round-trip between decoded glyphs and wire offsets', () => {
  const spans = runsOf(markdownParts('A &amp;B')).map((run, index) => ({
    firstChild: { textContent: run.text, nodeType: 3, TEXT_NODE: 3, rect: { bottom: index + 1 } },
    dataset: { sourceOffset: String(run.offset), sourceLength: run.sourceLength?.toString() },
  }));
  type Words = (typeof spans)[number]['firstChild'];
  let selected: Words;
  const range = {
    selectNodeContents(words: Words) { selected = words; },
    setStart(words: Words) { selected = words; },
    setEnd() {},
    getBoundingClientRect() { return selected.rect; },
    getClientRects() { return [selected.rect]; },
  };
  const block = {
    querySelector: () => ({ querySelectorAll: () => spans }),
    ownerDocument: { createRange: () => range },
  } as unknown as HTMLElement;
  assert.equal(letterAt(block, 1), 2);
  assert.equal(lineOf(block, 6), spans[1].firstChild.rect);
  assert.equal(letterAt(block, 2), 7);
  assert.equal(lineOf(block, 7), spans[2].firstChild.rect);
});

test('decodes a link destination before applying the HTTP(S) policy', () => {
  const base = 'https://remote.example.org/conversation/';
  const href = markdownUrl('https://example.org/?x=1&amp;y=2', base);
  assert.equal(href && new URL(href).searchParams.get('y'), '2');
  for (const value of ['&#109;ailto:info@example.org', '&Tab;mailto:info@example.org',
    'mailto&colon;info@example.org', '%20%20mailto:info@example.org']) {
    assert.equal(markdownUrl(value, base), undefined);
  }
  assert.equal(markdownUrl('notes%20today', base), `${base}notes%20today`);
});

test('keeps long prose, tables and fenced code formatted', () => {
  const prose = '**Trip**: ' + 'A paragraph about the trip. '.repeat(8_000);
  for (const size of [17_000, 60_000, 200_000]) {
    const [part] = markdownParts(prose.slice(0, size));
    assert.equal(part.token.type, 'paragraph');
    assert.equal(part.children[0].token.type, 'strong');
  }
  const table = '| Place | Note |\n| --- | --- |\n' + '| Rome | **Sunny** |\n'.repeat(1_000);
  assert.equal(runsOf(markdownParts(table)).filter(run => run.text === 'Sunny').length, 1_000);
  assert.equal(markdownParts(table)[0].token.type, 'table');

  const code = ' '.repeat(80) + '*'.repeat(90) + '\n' + '[value]'.repeat(50) + '\n';
  const raw = '# Example\n\n```text\n' + code.repeat(1_000) + '```\n\n**After**';
  const parts = markdownParts(raw);
  assert.deepEqual(parts.map(part => part.token.type), ['heading', 'code', 'paragraph']);
  assert.equal(runsOf([parts[1]])[0].offset, raw.indexOf(code));
});

test('falls back to plain text when a section exceeds its formatting budget', () => {
  const raw = Array.from({ length: 450 }, (_, index) => `[Place ${index}](/places/${index})`).join(' ');
  assert.deepEqual(runsOf(markdownParts(raw)), [{ text: raw, offset: 0 }]);
});

test('keeps neighboring blocks formatted when a block falls back to plain text', () => {
  const outline = Array.from({ length: 40 }, (_, index) => '  '.repeat(index) + '- Chapter').join('\r\n');
  const raw = '# [Before][guide]\r\n\r\n' + outline + '\r\n\r\n**After**\r\n\r\n[guide]: /guide';
  const parts = markdownParts(raw);
  assert.deepEqual(parts.map(part => part.token.type), ['heading', 'text', 'paragraph', 'def']);
  assert.equal(parts[0].children[0].token.type, 'link');
  assert.equal(parts[2].children[0].token.type, 'strong');
  assert.deepEqual(runsOf([parts[1]]), [{ text: outline, offset: raw.indexOf(outline) }]);
  assert.equal(runsOf([parts[2]])[0].offset, raw.indexOf('After'));
});

test('keeps growing replies formatted and flushes the final reply immediately', (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const initial = '**Trip**: ' + 'A paragraph about the trip. '.repeat(2_300);
  const updates: MarkdownPart[][] = [];
  const stream = markdownStream(parts => updates.push(parts));
  stream.update(initial.slice(0, 17_000), true);
  stream.update(initial.slice(0, 60_000), true);
  stream.update(initial, true);
  assert.equal(updates.length, 1);
  assert.equal(updates[0][0].children[0].token.type, 'strong');
  context.mock.timers.tick(249);
  assert.equal(updates.length, 1);
  context.mock.timers.tick(1);
  assert.equal(updates.length, 2);
  const latest = updates[1][0].token;
  assert.ok(latest.type === 'paragraph');
  assert.equal(latest.raw, initial);
  const final = initial + ' [Guide](/guide)';
  stream.update(final, true);
  stream.update(final, false);
  assert.equal(updates.length, 3);
  assert.equal(updates[2][0].children.at(-1)?.token.type, 'link');
  context.mock.timers.tick(250);
  assert.equal(updates.length, 3);
  stream.stop();
});
