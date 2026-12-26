// The card of a request opens the terminal, where the person answers. What it opened closes again once that is done.
// A conversation that is known after the person began something in the terminal does not take its place.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { BACK_MS } from '../src/ui/catalogue/index.ts';
import type { ChatEvent, Fields } from '../src/ui/chat/reader.ts';
import { address, button } from './fixtures/ui/browser.ts';
import { conversation } from './fixtures/ui/conversation.ts';
import { saveMenuTest } from './fixtures/ui/tape.ts';

const asked = saveMenuTest();
/** What the workstation tells next in the turn of the request. */
const next = (at: number, data: Fields) => ({ ...asked.at(-1)!, sequence: asked.length + at, data }) as ChatEvent;
const over = (at: number, displayId = 'save') => next(at, { state: 'approval_resolved', displayId, outcome: 'cancelled' });
const another = (at: number) => next(at, { ...asked.at(-1)!.data, displayId: 'other', target: 'tests/menu-tab.spec.ts' });

/** A person in front of the question, with control, on a page with room for the conversation or for the terminal. */
async function answering(t: TestContext, by = 'Answer in the terminal') {
  const page = await conversation(t, { story: asked });
  const { root, window, wait, site } = page;
  const tap = (name: string) => button(root, name).click();
  tap(by);
  if (by === 'Terminal') tap('Take control');
  page.grant();
  return {
    ...page, tap,
    /** What the person sees now. */
    sees: () => ['conversation', 'terminal-panel'].filter((id) => !root.querySelector<HTMLElement>('#' + id)!.hidden).join(),
    does: (type: string, on: string) => root.querySelector(on)!.dispatchEvent(new window.Event(type, { bubbles: true }) as unknown as Event),
    /** The workstation tells this, and the page draws it. */
    async told(...events: ChatEvent[]) { await site.tell(events); await wait(); },
  };
}

test('an answer given in the terminal that the card opened leads back to the conversation, once nothing is asked any more', async (t) => {
  const { root, told, tap, sees, wait, typed } = await answering(t);
  tap('1');
  await wait(BACK_MS);
  assert.equal(sees(), 'terminal-panel', 'the request still waits');
  await told(over(1));
  assert.equal(sees(), 'terminal-panel', 'the person sees that their answer was taken');
  await wait(BACK_MS);
  assert.equal(sees(), 'conversation');
  assert.equal(root.ownerDocument.activeElement?.getAttribute('role'), 'log', 'no field opens the keyboard of a phone');
  assert.deepEqual(typed(), ['1']);
});

test('keys that go on, or another request, keep the person in the terminal until the last answer', async (t) => {
  const { told, tap, sees, wait } = await answering(t);
  tap('↓');
  await told(over(1));
  await wait(BACK_MS - 1);
  tap('Enter');
  await wait(BACK_MS - 1);
  assert.equal(sees(), 'terminal-panel', 'a finger that goes on tapping keys meets no other button');
  await told(another(2));
  await wait(BACK_MS);
  assert.equal(sees(), 'terminal-panel');
  tap('2');
  await told(over(3, 'other'));
  await wait(BACK_MS);
  assert.equal(sees(), 'conversation');
});

type Opening = Parameters<NonNullable<NonNullable<Parameters<typeof conversation>[1]>['before']>>[0];
const event = (type: string, on: string) => ({ root, window }: Opening) => root.querySelector(on)!.dispatchEvent(new window.Event(type, { bubbles: true }) as unknown as Event);
const begins: Readonly<Record<string, (page: Opening) => unknown>> = {
  'takes control': ({ root }) => button(root, 'Take control').click(),
  'touches its lines': event('pointerdown', '#terminal-output'),
  'types there': event('keydown', '#terminal-output'),
  'writes in its field': event('input', '#terminal-panel form input'),
  'opens its field by voice': event('click', '#terminal-panel form input'),
};
for (const [name, before] of Object.entries(begins)) test(`whoever ${name} before any conversation is known stays in the terminal, and is told that it came`, async (t) => {
  const { root } = await conversation(t, { story: asked, before });
  const [chat, terminal] = ['conversation', 'terminal-panel'].map((id) => root.querySelector<HTMLElement>('#' + id)!);
  const says = () => /Conversation ready · 1 pending/.test(root.textContent!);
  assert.deepEqual([chat.hidden, terminal.hidden, says()], [true, false, true]);
  button(root, 'Conversation').click();
  assert.deepEqual([chat.hidden, terminal.hidden, says()], [false, true, false]);
  button(root, 'Terminal').click();
  assert.deepEqual([chat.hidden, terminal.hidden, says()], [true, false, false], 'nobody has to be told twice');
});

test('a conversation shows by itself to a person who did nothing in the terminal', async (t) => {
  const { root } = await conversation(t, { story: asked });
  assert.deepEqual(['conversation', 'terminal-panel'].map((id) => root.querySelector<HTMLElement>('#' + id)!.hidden), [false, true]);
  assert.doesNotMatch(root.textContent!, /Conversation ready/);
});

type Page = Awaited<ReturnType<typeof answering>>;
const elsewhere: readonly [string, (page: Page) => unknown][] = [
  ['scrolls with a finger', ({ does }) => does('pointercancel', '#terminal-output')],
  ['scrolls with a wheel', ({ does }) => does('wheel', '#terminal-output')],
  ['reads above the last line', ({ surfaces }) => { Object.assign(surfaces[0], { atEnd: false }); surfaces[0].callbacks.scrolled(); }],
  ['writes in the field', ({ does }) => does('input', '#terminal-panel form input')],
  ['writes in the terminal', ({ surfaces }) => surfaces[0].callbacks.key('a')],
  ['pastes', ({ surfaces }) => surfaces[0].callbacks.paste('make focus')],
  ['interrupts the program', ({ tap }) => tap('Ctrl-C')],
  ['gives control back', ({ tap }) => tap('Release control')],
];
for (const [name, act] of elsewhere) for (const late of [false, true]) {
  test(`whoever ${name} ${late ? 'after' : 'before'} the end of the request stays in the terminal`, async (t) => {
    const page = await answering(t);
    const { told, tap, sees, wait } = page;
    if (!late) act(page);
    tap('1');
    await told(over(1));
    if (late) act(page);
    await wait(BACK_MS);
    await wait(BACK_MS);
    assert.equal(sees(), 'terminal-panel');
  });
}

test('the terminal stays when someone else has answered', async (t) => {
  const { told, sees, wait } = await answering(t);
  await told(over(1));
  await wait(BACK_MS);
  assert.equal(sees(), 'terminal-panel');
});

test('the terminal stays when the person had opened it', async (t) => {
  const { told, tap, sees, wait } = await answering(t, 'Terminal');
  tap('1');
  await told(over(1));
  await wait(BACK_MS);
  assert.equal(sees(), 'terminal-panel');
});

test('a cut settles nothing', async (t) => {
  const { socket, tap, sees, wait } = await answering(t);
  tap('1');
  socket.handlers.close();
  await wait();
  await wait(BACK_MS);
  assert.equal(sees(), 'terminal-panel');
});

test('a key that is not confirmed keeps the person in the terminal until they have looked', async (t) => {
  const { socket, told, tap, sees, wait } = await answering(t);
  tap('1');
  socket.emit({ t: 'term.in.ack', ch: address.ch, inSeq: 1, result: 'uncertain' });
  await told(over(1));
  await wait(BACK_MS);
  assert.equal(sees(), 'terminal-panel');
  tap('I checked, resume');
  await wait();
  await wait(BACK_MS);
  assert.equal(sees(), 'conversation');
});
