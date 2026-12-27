// SPDX-License-Identifier: Apache-2.0
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { expect, it } from 'vitest';
import { createKeyboard } from '../../../../src/workstation/agent-terminal/terminal/keyboard.js';
import { askingOn, createScreen } from '../../../../src/workstation/agent-terminal/terminal/screen.js';
import { visible, visibleLine } from '../../../../src/workstation/agent-terminal/terminal/visible.js';

it('makes hidden characters visible and leaves the text of people alone', () => {
  expect(visible('a\u001b[2Jb\u202e\u200b\r\nc\td\r')).toBe('a<U+001B>[2Jb<U+202E><U+200B>\nc\td<U+000D>');
  expect(visible('\u{e0041}\u3164\ud800')).toBe('<U+E0041><U+3164><U+D800>');
  expect(visible('Montréal, 東京, 👍')).toBe('Montréal, 東京, 👍');
  expect(visibleLine('a\nb')).toBe('a b');
});

it('writes plain lines without color or waiting line outside a terminal', () => {
  let out = '';
  const screen = createScreen({ out: { write: (text) => { out += text; } }, env: {}, mask: (text) => text.replace('sk-secret', '[masked]') });
  screen.line('progress', 'Waiting');
  screen.text('key sk-secret');
  screen.line('diff', '+a\n-b');
  screen.line('assistant', 'text \u001b]0;title\u0007\n');
  expect(out).toBe('key [masked]\n    +a\n    -b\ntext <U+001B>]0;title<U+0007>\n');
});

it('leaves the answer of a script to its output', () => {
  let out = '';
  const screen = createScreen({ out: { write: (text) => { out += text; } }, env: {}, withoutAnswer: true });
  screen.line('assistant', 'answer');
  screen.line('tool', 'Read a');
  expect(out).toBe('  Read a\n');
});

it('replaces the waiting line in place, also before the question of an approval', async () => {
  let out = '';
  const screen = createScreen({ out: { isTTY: true, columns: 20, write: (text) => { out += text; } }, env: { NO_COLOR: '1' } });
  screen.line('progress', 'a very long line that does not fit');
  screen.line('progress', 'two');
  const approver = askingOn(screen, { ask: async () => { out += 'QUESTION'; return { granted: false } as never; } });
  await approver.ask({ asks: 'edit' } as never, new AbortController().signal);
  expect(out).toBe('  a very long li...\r\u001b[2K  two...\r\u001b[2KQUESTION');
});

it('shows the state of the session only when it changed', () => {
  let out = '';
  const screen = createScreen({ out: { write: (text) => { out += text; } }, env: {} });
  const status = { folder: '/home/me/sentropic', branch: 'main', model: 'm', memory: 'on', messages: 1, commands: 'offline bash' } as const;
  screen.status(status);
  screen.status(status);
  screen.status({ ...status, branch: null, messages: null, memory: 'off' });
  expect(out).toBe('sentropic | main | m | memory on | 1 message | commands: offline bash\nsentropic | no branch | m | memory off | messages off | commands: offline bash\n');
});

const keyboard = (terminal: boolean) => {
  const input = Object.assign(new PassThrough(), { isTTY: terminal, setRawMode: () => {} }), output = Object.assign(new PassThrough(), { isTTY: terminal, columns: 80 });
  output.resume();
  const signals = new EventEmitter();
  return { input, output, signals, keys: createKeyboard({ input: input as never, output: output as never, signals: signals as never }) };
};

it('keeps the API key out of terminal output and the ordinary prompt history', async () => {
  const { input, output, keys } = keyboard(true);
  let displayed = '';
  output.on('data', (chunk) => { displayed += chunk.toString(); });
  const secret = keys.readSecret!('Mistral API key > ');
  input.write('synthetic-private-key\r');
  expect(await secret).toEqual({ kind: 'line', text: 'synthetic-private-key' });
  const next = keys.read('> ');
  input.write('\u001b[A\r');
  expect(await next).toEqual({ kind: 'line', text: '' });
  expect(displayed).toContain('Mistral API key > ');
  expect(displayed).not.toContain('synthetic-private-key');
});

it('reads a paste as one message, a line that continues, and the end', async () => {
  const { input, keys } = keyboard(true);
  let typed = keys.read('> ');
  input.write('one\rtwo\rthree\r');
  expect(await typed).toEqual({ kind: 'line', text: 'one\ntwo\nthree' });
  typed = keys.read('> ');
  input.write('first\\\r');
  setTimeout(() => input.write('second\r'), 60);
  expect(await typed).toEqual({ kind: 'line', text: 'first\nsecond' });
  typed = keys.read('> ');
  input.write('\u001b[A\r');
  expect((await typed)).toEqual({ kind: 'line', text: 'second' });
  typed = keys.read('> ');
  input.write('\u0004');
  expect(await typed).toEqual({ kind: 'end' });
});

it('drops a started line at Ctrl-C, then gives the interruption', async () => {
  const { input, keys, signals } = keyboard(true);
  let typed = keys.read('> ');
  input.write('half\u0003');
  input.write('whole\r');
  expect(await typed).toEqual({ kind: 'line', text: 'whole' });
  typed = keys.read('> ');
  input.write('\u0003');
  expect(await typed).toEqual({ kind: 'interrupt' });
  let stops = 0;
  const free = keys.onInterrupt(() => { stops += 1; });
  signals.emit('SIGINT');
  free();
  signals.emit('SIGINT');
  expect(stops).toBe(1);
});
