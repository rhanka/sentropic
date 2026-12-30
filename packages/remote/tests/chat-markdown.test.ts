import assert from 'node:assert/strict';
import { findPackageJSON, registerHooks } from 'node:module';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { MarkdownPart } from '../src/ui/chat/markdown.ts';

// The package's public entry also imports Svelte components, which Node cannot load.
const streamdown = findPackageJSON('svelte-streamdown', import.meta.url)!;
const lexer = new URL('./dist/marked/index.js', pathToFileURL(streamdown)).href;
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(specifier === 'svelte-streamdown' ? lexer : specifier, context);
  },
});
const { markdownParts, markdownUrl } = await import('../src/ui/chat/markdown.ts');
hooks.deregister();

function runsOf(parts: MarkdownPart[]): MarkdownPart['runs'] {
  return parts.flatMap(part => [...part.runs, ...runsOf(part.children)]);
}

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

test('falls back to plain text', () => {
  const long = 'A paragraph about the trip. '.repeat(1_000);
  const outline = Array.from({ length: 40 }, (_, index) => '  '.repeat(index) + '- chapter').join('\n');
  for (const raw of [long, outline]) {
    let calls = 0;
    const parts = markdownParts(raw, () => { calls++; return []; });
    assert.equal(calls, 0);
    assert.deepEqual(parts.map(part => part.runs), [[{ text: raw, offset: 0 }]]);
  }
});
