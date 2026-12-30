// A question stays open until someone answers it, and the page is often opened because it waits.
import { existsSync, readdirSync, utimesSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { fixtureGrant } from './fixtures.js';
import { digestOf, terminalHost } from './plugin-terminal.js';

const state = (result: unknown) => Promise.race([result, 'open']);

/** A question on the terminal of a session that nobody reads yet. */
async function question(why = '') {
  const context = await terminalHost('question', why);
  const { h, ask } = context;
  h.detach();
  ask();
  const result = h.reply();
  h.state();
  await h.advance(0);
  h.calls.length = 0;
  /** The module looks once a second. A new id also waits for its digest, outside the manual clock. */
  const look = async () => {
    await h.advance(1000);
    return vi.waitFor(() => {
      const file = h.read('ask');
      expect(file.at).toBe(h.now());
      return file;
    }, { interval: 5 });
  };
  const choose = (id: string, option: number) => {
    const { input } = h.read('ask').asks[0];
    context.answer({ v: 2, digest: digestOf(input), decision: 'allow', answers: [{ options: [option] }] }, id);
    utimesSync(h.file(id + '.answer'), new Date(h.now()), new Date(h.now()));
    const { question: text, options } = input.questions[0];
    return { decision: { behavior: 'allow', updatedInput: { ...input, answers: { [text]: options[option].label } } } };
  };
  return { ...context, result, look, choose };
}

it('offers a question to the page that opens after it', async () => {
  const { h, result, look, choose } = await question();
  for (let i = 0; i < 5; i++) await h.advance(1000);
  h.ask(true);
  const { grant, asks: [{ id }] } = await look();
  expect(grant).toBe(fixtureGrant);
  expect(id).toMatch(/^[a-f0-9-]{36}$/);
  const decision = choose(id, 1);
  await h.advance(100);
  expect(await result).toEqual(decision);
  expect(existsSync(h.file(id + '.taken'))).toBe(true);
});

it.each([false, true])('neither writes nor makes an id while nobody reads the question (text lease=%s)', async lease => {
  const uuid = vi.spyOn(crypto, 'randomUUID');
  try {
    const { h, result, run } = await question();
    if (lease) h.ask();
    const before = readdirSync(h.dir);
    for (let i = 0; i < 5; i++) await h.advance(1000);
    expect(readdirSync(h.dir)).toEqual(before);
    for (const call of ['tool_input', 'write']) expect(h.calls).not.toContain(call);
    expect(run).not.toHaveBeenCalled();
    expect(uuid).not.toHaveBeenCalled();
    expect(await state(result)).toBe('open');
  } finally { uuid.mockRestore(); }
});
