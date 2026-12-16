import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';

import { createCspStyle } from '../src/ui/terminal/csp-style.ts';
import { assertNoInlineStyle, rewriteXterm } from '../src/ui/terminal/xterm-csp.mjs';

const source = readFileSync(createRequire(import.meta.url).resolve('@xterm/xterm/lib/xterm.mjs'), 'utf8');

test("the locked xterm release injects no style that `style-src 'self'` refuses once built", () => {
  assert.throws(() => assertNoInlineStyle(source), /style-src 'self'/u);
  const built = rewriteXterm(source);
  assertNoInlineStyle(built);
  assert.equal(built.match(/createCspStyle\(/gu)?.length, 3);
  assert.match(built, /\.style\.cssText\+=`\$\{\w+\};`/u);
});

test('another shape of xterm fails the build instead of shipping an unreadable terminal', () => {
  assert.throws(() => rewriteXterm(source.replace('createElement("style")', 'createElement("link")')), /2 sites .* expected 3/u);
  assert.throws(() => rewriteXterm(built()), /0 sites/u);
  function built() { return rewriteXterm(source); }
});

test('a terminal style is a constructed sheet, replaced in place and withdrawn with its element', () => {
  class Sheet { rules = ''; replaceSync(text: string) { this.rules = text; } }
  const kept = new Sheet();
  let detached = 0;
  const doc = {
    adoptedStyleSheets: [kept], defaultView: { CSSStyleSheet: Sheet },
    createElement: (name: string) => ({ name, hidden: false, remove() { detached += 1; } }),
  };
  const element = createCspStyle(doc as unknown as Document);
  assert.deepEqual([(element as unknown as { name: string }).name, element.hidden], ['div', true]);
  element.textContent = '.a{color:red}';
  element.textContent = '.a{color:blue}';
  assert.deepEqual(doc.adoptedStyleSheets.map((sheet) => sheet.rules), ['', '.a{color:blue}']);
  element.remove();
  assert.deepEqual([doc.adoptedStyleSheets, detached], [[kept], 1]);
});
