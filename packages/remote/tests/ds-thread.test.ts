import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { REST_MS } from '../src/ui/ds/chat-thread.ts';
import { element, listen } from '../src/ui/ds/contract.ts';
import type { ChatArgument, ChatMessage, ThreadProperties } from '../src/ui/ds/contract.ts';
import { defineElements } from '../src/ui/ds/elements.ts';
import { browserFixture, button } from './fixtures/ui/browser.ts';
import { same } from './fixtures/ui/same.ts';

const PART = 100;
const said = (id: string, text = 'Words of ' + id): ChatMessage =>
  ({ id, role: 'assistant', status: 'completed', variant: 'code', authorLabel: 'Claude', blocks: [{ type: 'text', id: id + '-text', text }] });
const tool = (id: string, expanded: boolean, args: readonly ChatArgument[] = [{ name: 'command', text: 'make test' }]): ChatMessage => ({ ...said(id), blocks: [{
  type: 'tool-call', id: id + '-tool', toolCallId: id, toolName: 'Bash', status: 'completed', args, result: 'ok', truncated: false, expanded,
  statusLabels: { completed: 'done' }, labels: { args: 'Request', result: 'Result', truncated: 'Cut' },
}] });
const many = (count: number, from = 1) => Array.from({ length: count }, (_, index) => said('m' + (from + index)));

/** The thread in a page where each part of a message is 100 px high, and the thread 300 px. */
function laidOut(t: TestContext) {
  const { root, window } = browserFixture();
  t.after(() => window.happyDOM.close());
  const win = root.ownerDocument.defaultView!;
  let resized = () => {};
  const watched = new Set<Element>();
  Object.assign(win, { ResizeObserver: class {
    constructor(run: () => void) { resized = () => { if (watched.size) run(); }; }
    observe(node: Element) { watched.add(node); }
    disconnect() { watched.clear(); }
  } });
  defineElements(win);
  const thread = element(root, 'st-chat-thread');
  const draw = (messages: readonly ChatMessage[], more: Partial<ThreadProperties> = {}) => thread.assign({
    label: 'Conversation', messages, hasOlder: false, loadingOlder: false,
    labels: { latest: 'Latest', newActivity: 'New', older: 'Earlier', loadingOlder: 'Loading' }, ...more,
  });
  draw([]);
  const log = thread.querySelector<HTMLElement>('[role=log]')!;
  let height = 3 * PART;
  let top = 0;
  const parts = () => [...thread.querySelectorAll('.st-chatMessage__text, .st-chatToolCall, .st-chatToolCall__section')];
  const whole = () => height && parts().length * PART;
  win.Element.prototype.getBoundingClientRect = function () {
    const y = this === log ? 0 : parts().findIndex((part) => this.contains(part)) * PART - top;
    return { top: y, bottom: y + PART, left: 0 } as DOMRect;
  };
  Object.defineProperties(log, {
    clientHeight: { get: () => height },
    scrollHeight: { get: whole },
    // A browser keeps the place between the two ends.
    scrollTop: { get: () => top, set(value: number) { top = Math.max(0, Math.min(value, whole() - height)); } },
  });
  const asked: string[] = [];
  for (const type of ['st-thread-older', 'st-tool-toggle']) thread.addEventListener(type, () => asked.push(type));
  const scroll = (to: number) => { log.scrollTop = to; log.dispatchEvent(new win.Event('scroll')); };
  const jump = () => thread.querySelector<HTMLButtonElement>('.st-chatThread__newMessages');
  return {
    root, doc: root.ownerDocument, thread, log, draw, scroll, jump, asked, watched,
    resize: (to: number) => { height = to; top = to && top; resized(); }, at: () => top,
  };
}

test('the thread follows its end while the person reads there, and only then', (t) => {
  const { doc, draw, scroll, jump, log, at } = laidOut(t);
  draw(many(5));
  assert.deepEqual([at(), jump()?.textContent], [200, undefined]);
  draw(many(6));
  assert.equal(at(), 300);
  scroll(297);
  draw(many(7));
  assert.equal(at(), 400, 'three pixels are the end');
  scroll(250);
  assert.equal(jump()!.getAttribute('aria-label'), 'Latest', 'the way back shows as soon as the end is left');
  draw(many(9));
  assert.deepEqual([at(), jump()!.textContent], [250, 'New']);
  jump()!.focus();
  jump()!.click();
  assert.deepEqual([at(), jump()?.textContent, doc.activeElement === log], [600, undefined, true]);
});

test('what a person opens stays under their eyes', (t) => {
  const { thread, draw, asked, at } = laidOut(t);
  const messages = (open: boolean) => [...many(4), tool('call', open)];
  draw(messages(false));
  assert.equal(at(), 200);
  thread.addEventListener('st-tool-toggle', () => draw(messages(true)));
  button(thread, 'Bash · done').click();
  assert.deepEqual([asked, at(), thread.atBottom], [['st-tool-toggle'], 200, false]);
  assert.match(thread.textContent!, /Request.*make test.*Result.*ok/s);
});

test('what a person reads of a request stays while the rest of it comes', (t) => {
  const { doc, thread, draw } = laidOut(t);
  const ask = (...args: ChatArgument[]) => draw([tool('call', true, args)]);
  const frames = () => [...thread.querySelectorAll('.st-chatArgument [role=group]')];
  const told = () => frames().map(({ children }) => [...children].map((line) => line.localName + ' ' + line.textContent));
  ask({ name: 'content', lines: [{ text: 'Monday' }, { text: 'Tue' }] });
  const [frame] = frames();
  const [monday, tuesday] = frame.children;
  (frame as HTMLElement).focus();
  ask({ name: 'File', text: 'week.txt' }, { name: 'content', lines: [{ text: 'Monday' }, { text: 'Tuesday' }, { text: '' }, { text: 'Friday' }] });
  same(frames()[0], frame, 'the same frame, with its scroll and its focus');
  same(doc.activeElement, frame);
  same(frame.children[0], monday);
  same(frame.children[1], tuesday);
  assert.deepEqual(told(), [['span Monday', 'span Tuesday', 'span ', 'span Friday']]);
  const [old, now, stays] = [{ text: 'six', change: 'removed' }, { text: 'seven', change: 'added' }, { text: 'days' }] as const;
  ask({ lines: [old, now] }, { name: 'replace_all', text: 'true' }, { lines: [old] });
  const changes = frames();
  ask({ lines: [stays, old, now] }, { name: 'replace_all', text: 'true' }, { lines: [now] });
  assert.deepEqual(told(), [['span days', 'del six', 'ins seven'], ['ins seven']]);
  changes.forEach((change, at) => same(frames()[at], change));
  ask({ lines: [now] });
  assert.deepEqual(told(), [['ins seven']]);
  assert.equal(thread.querySelector('.st-chatToolCall__args')!.textContent, 'seven');
});

test('a line keeps its place when older messages come above it', (t) => {
  const { thread, draw, scroll, at } = laidOut(t);
  draw(many(6, 10));
  scroll(130);
  const anchor = thread.captureAnchor()!;
  assert.deepEqual(anchor, { messageId: 'm11', blockId: 'm11-text', offset: -30 });
  draw([...many(4, 6), ...many(6, 10)]);
  assert.equal(thread.restoreAnchor(anchor), true);
  assert.equal(at(), 530);
  assert.equal(thread.restoreAnchor({ ...anchor, messageId: 'gone' }), false);
});

test('the top asks for what comes before, once, and its button keeps the focus while it waits', (t) => {
  const { doc, thread, log, draw, scroll, asked } = laidOut(t);
  draw(many(8), { hasOlder: true });
  scroll(200);
  scroll(20);
  assert.deepEqual(asked, ['st-thread-older']);
  const older = button(thread, 'Earlier');
  older.focus();
  draw(many(8), { hasOlder: true, loadingOlder: true });
  scroll(10);
  older.click();
  assert.deepEqual([asked.length, older.textContent, doc.activeElement === older], [1, 'Loading', true]);
  draw(many(8));
  assert.equal(doc.activeElement === log, true, 'the button leaves, the keyboard stays in the thread');
  scroll(0);
  assert.equal(asked.length, 1, 'nothing comes before');
});

test('a conversation shorter than its place asks by itself for what comes before, once for each top', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { thread, draw, resize } = laidOut(t);
  const asked: boolean[] = [];
  listen(thread, 'st-thread-older', ({ byHand }) => asked.push(byHand));
  const rest = () => { t.mock.timers.tick(REST_MS); return asked.length; };
  draw(many(2, 10));
  assert.equal(rest(), 0, 'nothing comes before');
  draw(many(2, 10), { hasOlder: true });
  t.mock.timers.tick(REST_MS - 1);
  assert.deepEqual(asked, [], 'a session opened in passing asks for nothing');
  draw(many(3, 10), { hasOlder: true });
  t.mock.timers.tick(1);
  assert.deepEqual(asked, [false], 'an answer that grows does not put it off, and nobody made a gesture');
  draw(many(3, 10), { hasOlder: true, loadingOlder: true });
  assert.equal(rest(), 1);
  draw(many(3, 10), { hasOlder: true });
  assert.equal(rest(), 1, 'what does not come is not asked for again');
  button(thread, 'Earlier').click();
  assert.deepEqual(asked, [false, true], 'but by the person');
  draw(many(4, 9), { hasOlder: true });
  assert.equal(rest(), 2, 'the place is full, and its top out of sight');
  resize(500);
  assert.equal(rest(), 3, 'a wider place shows the top again');
  draw(many(5, 8), { hasOlder: true });
  resize(0);
  assert.equal(rest(), 3, 'out of sight nothing is asked for');
  resize(500);
  thread.remove();
  assert.equal(rest(), 3, 'nor out of the page');
});

test('while nobody knows whether something came before, the top asks and shows no button', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { thread, draw, scroll, asked } = laidOut(t);
  const buttons = () => [...thread.querySelectorAll('.st-chatThread__older')].map(({ textContent }) => textContent);
  draw(many(2), { hasOlder: undefined });
  t.mock.timers.tick(REST_MS);
  assert.deepEqual([asked, buttons()], [['st-thread-older'], []]);
  draw(many(8, 20), { hasOlder: undefined });
  scroll(200);
  scroll(0);
  assert.deepEqual([asked.length, buttons()], [2, []]);
  draw(many(8, 20), { hasOlder: true });
  assert.deepEqual(buttons(), ['Earlier']);
});

test('what is said of the past has its place from the first drawing on, and keeps it', (t) => {
  const { log, draw } = laidOut(t);
  const past = () => log.firstElementChild!.classList.contains('st-chatThread__past') ? log.firstElementChild!.textContent : 'no place';
  draw(many(2));
  assert.equal(past(), 'no place', 'nothing came before the first message');
  draw(many(2), { hasOlder: undefined });
  const [place, words] = [log.firstElementChild, past()];
  assert.equal(words, '', 'nobody knows yet');
  for (const [more, said] of [
    [{ hasOlder: true, loadingOlder: true }, 'Loading'], [{ hasOlder: true }, 'Earlier'],
    [{ olderNotice: 'Not here' }, 'Not here'], [{ olderNotice: undefined }, ''],
  ] as const) {
    draw(many(2), more);
    assert.equal(past(), said);
    same(log.firstElementChild, place, 'the lines under it do not move');
  }
  draw([]);
  assert.equal(past(), 'no place', 'the conversation is gone');
});

test('a thread out of sight comes back to its place, or to its end', (t) => {
  const { draw, scroll, resize, at } = laidOut(t);
  draw(many(8));
  scroll(120);
  resize(0);
  draw(many(9));
  resize(300);
  assert.equal(at(), 120);
  scroll(600);
  resize(0);
  draw(many(12));
  resize(300);
  assert.equal(at(), 900);
  resize(200);
  assert.equal(at(), 1000, 'a keyboard that opens does not hide the last line');
});

test('a closed thread is watched by nothing, and one put back in the page finds its place again', (t) => {
  const { root, thread, draw, scroll, resize, watched, at } = laidOut(t);
  draw(many(8));
  assert.equal(watched.size, 2);
  scroll(120);
  thread.remove();
  assert.equal(watched.size, 0, 'the window does not keep the conversation of a closed session');
  scroll(0); // A browser forgets the place of what leaves the page.
  root.append(thread);
  assert.deepEqual([watched.size, at()], [2, 120]);
  scroll(500);
  resize(200);
  assert.equal(at(), 600, 'and follows its size again');
});
