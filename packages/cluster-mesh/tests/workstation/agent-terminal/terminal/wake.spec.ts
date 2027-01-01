// SPDX-License-Identifier: Apache-2.0
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { createKeyboard } from '../../../../src/workstation/agent-terminal/terminal/keyboard.js';

const terminal = () => {
  const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {} }), output = Object.assign(new PassThrough(), { isTTY: true, columns: 80 });
  let shown = '';
  output.on('data', (part: Buffer) => { shown += part.toString('utf8'); });
  return { input, output, keyboard: createKeyboard({ input: input as never, output: output as never }), shown: () => shown };
};

it('also stops reviews when Ctrl-C clears a draft', async () => {
  const { input, keyboard } = terminal(), cancel = vi.fn();
  const line = keyboard.read('> ', undefined, false, cancel);
  input.write('half\x03');
  input.write('\x03');
  expect(await line).toEqual({ kind: 'interrupt' });
  expect(cancel).toHaveBeenCalledOnce();
});

it('should show a line above an open question, and bring back what is typed', async () => {
  const { input, output, keyboard, shown } = terminal(), read = keyboard.read('> ');
  input.write('half');
  await vi.waitFor(() => { expect(shown()).toContain('half'); });
  const before = shown().length;
  keyboard.aside(() => { output.write('from another agent\n'); });
  await vi.waitFor(() => { expect(shown().slice(before)).toMatch(/^\r\u001b\[Jfrom another agent\n[\s\S]*> half/); });
  input.write(' done\r');
  expect(await read).toEqual({ kind: 'line', text: 'half done' });
  keyboard.aside(() => { output.write('alone\n'); });
  await vi.waitFor(() => { expect(shown()).toMatch(/alone\n$/); });
});

it('should give way to a message without losing the line that the owner types', async () => {
  const { input, keyboard } = terminal();
  const soon = new AbortController(), first = keyboard.read('> ', soon.signal);
  soon.abort();
  expect(await first).toEqual({ kind: 'wake' });

  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  try {
    const wake = new AbortController(), second = keyboard.read('> ', wake.signal);
    let given = false;
    void second.then(() => { given = true; });
    input.write('half a li');
    await vi.advanceTimersByTimeAsync(5_000);
    wake.abort();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(given).toBe(false);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(await second).toEqual({ kind: 'wake' });
  } finally { vi.useRealTimers(); }
  // A question between the two, such as a menu, does not get the draft.
  const menu = keyboard.read('Number > ');
  input.write('3\r');
  expect(await menu).toEqual({ kind: 'line', text: '3' });
  const third = keyboard.read('> ', new AbortController().signal);
  input.write('ne\r');
  expect(await third).toEqual({ kind: 'line', text: 'half a line' });
});
