import { expect, it } from 'vitest';
import { mayBeCut, PAGE_STOP, plainLine, typedKind } from '../../src/workstation/local/h2a/runtime/remote-agent/typing-guard.js';

it.each(['ok', 'Réponds en une ligne, s’il te plaît.', 'a/b and c!', 'write to me@example.test', 'it costs 5$', '👍🏽 go',
  'use @file then stop', 'x'.repeat(4092)])('takes a plain line (%#)', text => {
  expect(typedKind(text)).toBe('text');
  expect(plainLine(text)).toBe(true);
});

it.each(['/help', '!ls', '@file', '#note', '$skill', '?x', ' /help', '\u200b/help', '\ufeff!ls'])(
  'refuses a first sign that a tool acts on (%j)', text => { expect(plainLine(text)).toBe(false); });

it.each(['look at @', 'look at @src', 'look at @src ', 'use $skill', 'see (@src', 'see "$x'])(
  'refuses a last word that can hold a list open (%j)', text => { expect(plainLine(text)).toBe(false); });

it.each(['a\nb', 'a\rb', 'a\tb', 'ok\r', 'ok\n', '\r\n', '\x1b[200~ok\x1b[201~', '\x1b[200~', 'a\x1bb', 'a\x03', 'a\x7f',
  'a\x9bb', 'a\u2028b', '\x1b\r', '\x1bOM', '\x1b[13u', '\x1b[27;5;13~', '\x1b[Aok', PAGE_STOP, '  '])(
  'refuses line, control and paste signs, and never takes them for a key (%j)', text => {
    expect(typedKind(text)).toBe('text');
    expect(plainLine(text)).toBe(false);
  });

it.each(['a', '1', 'y', ' ', 'é', '👍', '\t', '\x1b', '\x03', '\x7f', '\x1b[A', '\x1b[B\x1b[B', '\x1bOC', '\x1b[1;5D', '\x1b[3~',
  '\x1b[Z', '\x1b[I', '\x1b[<0;12;7M'])('lets a key pass (%j)', text => { expect(typedKind(text)).toBe('key'); });

it.each(['\r', '\n'])('knows a lone Return (%j)', text => { expect(typedKind(text)).toBe('return'); });

it('refuses a record that can be the start of a longer text', () => {
  for (const text of ['x'.repeat(4096), 'x'.repeat(4093), 'é'.repeat(2047)]) {
    expect(mayBeCut(text)).toBe(true);
    expect(plainLine(text)).toBe(false);
  }
  expect(mayBeCut('x'.repeat(4092))).toBe(false);
});
