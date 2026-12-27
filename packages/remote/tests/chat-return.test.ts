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
const another = (at: number) => next(at, { ...asked.at(-1)!.data, displayId: 'other', target: 'reports/monthly.svg' });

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
