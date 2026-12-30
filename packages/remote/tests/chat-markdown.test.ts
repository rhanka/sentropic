import assert from 'node:assert/strict';
import { findPackageJSON, registerHooks } from 'node:module';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

// The package's public entry also imports Svelte components, which Node cannot load.
const streamdown = findPackageJSON('svelte-streamdown', import.meta.url)!;
const lexer = new URL('./dist/marked/index.js', pathToFileURL(streamdown)).href;
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(specifier === 'svelte-streamdown' ? lexer : specifier, context);
  },
});
const { markdownParts } = await import('../src/ui/chat/markdown.ts');
hooks.deregister();

test('falls back to plain text', () => {
  const raw = '**draft**';
  const parts = markdownParts(raw, () => { throw new Error('Unavailable'); });
  assert.deepEqual(parts.map(part => part.runs), [[{ text: raw, offset: 0 }]]);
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
