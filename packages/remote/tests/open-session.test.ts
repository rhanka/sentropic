import assert from 'node:assert/strict';
import { test } from 'node:test';
import { joined } from './fixtures/ui/joined.ts';
import { sameAll } from './fixtures/ui/same.ts';
import { tape, menuReview } from './fixtures/ui/tape.ts';

const timeout = 10_000;
const written = ({ f }: Awaited<ReturnType<typeof joined>>) => {
  const conversation = f.root.querySelector<HTMLElement>('#conversation')!;
  // A single reply can contain several text bubbles and tool calls. Keep every part for identity checks.
  const parts = [...conversation.querySelectorAll<HTMLElement>('[data-message][data-part]')];
  const turns = new Set(parts.map(part => part.dataset.message));
  assert.equal(new Set(parts.map(part => part.dataset.part)).size, parts.length, 'each part appears once');
  return { conversation, parts, turns, text: conversation.textContent! };
};

test('a person opens a session on its conversation, and a cut of its workstation takes nothing away', { timeout }, async (t) => {
  const events = menuReview();
  const j = await joined(t, events);
  await j.settle();
  const before = written(j);
  assert.equal(before.conversation.hidden, false, 'the conversation comes first');
  assert.match(before.text, /Fix the keyboard focus.*The menu loses focus on Escape\..*menu\.ts.*All three checks passed\./s);
  assert.equal(before.turns.size, 2, 'a question and its answer');

  j.drop();
  await j.settle();
  const cut = written(j);
  assert.equal(cut.conversation.hidden, false);
  sameAll(cut.parts, before.parts, 'the same turns, in the same place');
  assert.match(cut.text, /All three checks passed\./);
  assert.match(cut.text, /Reconnecting/, 'and the page says that it waits');

  // What the workstation said while nobody heard it comes after what was read.
  const next = tape('next');
  next.user('What about Shift-Tab?');
  next.words('Shift-Tab still moves to the previous control.');
  next.done();
  events.push(...next.events);
  const back = j.s.node();
  j.share(back);
  back.opened(back.socket.last('term.open').ch, 7);
  back.catalogue();
  await j.settle();
  const after = written(j);
  sameAll(after.parts.slice(0, before.parts.length), before.parts, 'still the same turns');
  assert.match(after.text, /All three checks passed\..*What about Shift-Tab\?.*Shift-Tab still moves to the previous control\./s);
  assert.doesNotMatch(after.text, /Reconnecting/);
  assert.equal(after.turns.size, 4, 'nothing is told twice');
});

test('a page that loses its own connection keeps the conversation, and goes on from it', { timeout }, async (t) => {
  const events = menuReview();
  const j = await joined(t, events);
  await j.settle();
  const before = written(j);
  assert.equal(before.turns.size, 2);
  j.pages[0].cut();
  await j.settle();
  sameAll(written(j).parts, before.parts);
  j.retries.pop()!();
  await j.pages[1].open();
  j.node.opened(undefined, 7);
  await j.settle();
  const after = written(j);
  sameAll(after.parts, before.parts);
  assert.doesNotMatch(after.text, /Reconnecting/);
});

test('a session that ends leaves nothing of its conversation in the page', { timeout }, async (t) => {
  const j = await joined(t, menuReview());
  await j.settle();
  assert.match(written(j).text, /restores focus/);
  j.node.receive({ t: 'term.exit', ch: j.node.socket.last('term.open').ch, sid: 'sid', reason: 'opt-out' });
  await j.settle();
  assert.doesNotMatch(j.f.root.textContent!, /restores focus/);
});
