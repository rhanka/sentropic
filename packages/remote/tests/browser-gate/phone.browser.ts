// A real conversation read on a phone, with one finger: each test starts from what a person could not do
// on the page of a real trial. 412 px wide, on the page as it is built and served.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { Locator, Page } from 'playwright';
import type { ChatEvent } from '../../src/ui/chat/reader.ts';
import { messages } from '../../src/ui/i18n/messages.ts';
import type { MessageKey } from '../../src/ui/i18n/messages.ts';
import { REST_MS } from '../../src/ui/ds/chat-thread.ts';
import { PHONE, liveBrowser, swipe } from '../fixtures/live/chromium.ts';
import { workstation } from '../fixtures/live/peers.ts';
import { capabilities } from '../fixtures/ui/site.ts';
import { pageOf, saveReport, tape, weeklyReport } from '../fixtures/ui/tape.ts';

const name = 'Weekly report';
const fr = (key: MessageKey) => messages[key].fr;

/** The session of `events` opened with a tap. `ready` comes before it, once the page is there. */
async function opened(t: TestContext, events?: readonly ChatEvent[], ready: (page: Page) => Promise<void> = async () => {}, title = name, workStatus = 'working') {
  const browser = await liveBrowser(t, {}, 'fr-CA', 'light', PHONE);
  const { live, page } = browser;
  await ready(page);
  const desk = await workstation(t, live, ['shell-1'], 'state.active', { workspaceId: 'ws-live', name: title, workStatus }, events);
  await page.getByRole('button', { name: title, exact: true }).tap();
  const conversation = page.locator('#conversation');
  const thread = conversation.getByRole('log');
  const call = (tool: string) => conversation.locator('.st-chatToolCall', { has: page.getByText(tool, { exact: true }) });
  return { ...browser, desk, conversation, thread, call, open: (tool: string) => call(tool).getByRole('button').tap() };
}

/** The phone is without a network for the time of `during`, then the page has its conversation back. */
async function cut({ page, context, dropConnections }: Awaited<ReturnType<typeof opened>>, during: () => Promise<unknown>) {
  await context.setOffline(true);
  dropConnections();
  await during();
  const back = page.waitForResponse((response) => response.url().endsWith('/bootstrap') && response.ok(), { timeout: 15_000 });
  await context.setOffline(false);
  await back;
}

/** The site answers about the older messages only once `open` is called: what the page shows before is known. */
function past() {
  let open = () => {};
  const answered = new Promise<void>((resolve) => { open = resolve; });
  return { open: () => open(), answered, hold: (page: Page) => page.route('**/history*', async (route) => { await answered; await route.continue(); }) };
}

/** Whether each letter of a text is on the screen without a scroll sideways, in the first place that shows it whole. */
const shows = (page: Page, text: string) => page.evaluate((words) => {
  const walker = document.createTreeWalker(document.querySelector('#conversation')!, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const at = node.textContent!.indexOf(words);
    if (at < 0 || !node.parentElement!.checkVisibility()) continue;
    const range = document.createRange();
    range.setStart(node, at);
    range.setEnd(node, at + words.length);
    let [left, right] = [0, innerWidth];
    for (let box = node.parentElement; box; box = box.parentElement) {
      const edge = box.getBoundingClientRect();
      if (getComputedStyle(box).overflowX !== 'visible') [left, right] = [Math.max(left, edge.left), Math.min(right, edge.right)];
    }
    if ([...range.getClientRects()].every((line) => line.left >= left - 1 && line.right <= right + 1)) return true;
  }
  return false;
}, text);

test('should show the lines of a change and of a written file, and the whole path of each request', async (t) => {
  const folder = '/home/zoe/projects/weekly-report/packages/charts/src/components/legend/';
  const before = ['const days = rows.slice(-6);', "const title = 'The six days before the one that the person has chosen';", 'return draw(days, title);'];
  const after = ['const days = rows.slice(-7);', "const title = 'The seven days that end with the one that the person has chosen';", 'return draw(days, title);'];
  const written = ['# Legend', '', 'It shows "seven" days, and the name of each one in the language of the person who reads.', '\tnpm run legend'];
  const turn = tape('changes');
  turn.user('Show seven days in the legend.');
  turn.tool('edit', 'Edit', { replace_all: false, file_path: folder + 'legend-of-the-week.ts', old_string: before.join('\n'), new_string: after.join('\n') }, 'File updated.');
  turn.tool('write', 'Write', { file_path: folder + 'README.md', content: written.join('\n') }, 'File created.');
  turn.tool('read', 'Read', { file_path: folder + 'legend.css', offset: 10, limit: 5 }, '10→.legend');
  turn.done();
  const { page, conversation, call, open } = await opened(t, turn.events);

  await open('Edit');
  assert.equal(await shows(page, folder + 'legend-of-the-week.ts'), true, 'the whole path of the changed file');
  assert.deepEqual(await call('Edit').getByRole('deletion').allInnerTexts(), before.slice(0, 2), 'the old lines');
  assert.deepEqual(await call('Edit').getByRole('insertion').allInnerTexts(), after.slice(0, 2), 'the new lines');
  for (const line of [...before, ...after]) assert.equal(await shows(page, line), true, line);
  await page.screenshot({ path: '/shots/phone-change.png' });
  await open('Edit');

  await open('Write');
  assert.equal(await shows(page, folder + 'README.md'), true, 'the whole path of the written file');
  for (const line of written) assert.equal(await shows(page, line), true, line);
  await page.screenshot({ path: '/shots/phone-written.png' });
  await open('Write');

  await open('Read');
  assert.equal(await shows(page, folder + 'legend.css'), true, 'the whole path of the file that was read');
  await open('Edit');
  await open('Write');
  assert.doesNotMatch(await conversation.innerText(), /\\n|\{"|"(?:file_path|old_string|new_string|content)"/, 'nothing that only a program reads');
});

test('should write out what an eye cannot see in a call, on its line and in what it asks for', async (t) => {
  const turn = tape('hidden');
  turn.user('Remove the old chart.');
  turn.tool('clean', 'Bash', { command: 'rm \u202egvs.dlo\u202c # chart', description: 'Remove\u200b the chart' }, 'done');
  turn.done();
  const { page, conversation } = await opened(t, turn.events);
  const command = 'rm \\u202egvs.dlo\\u202c # chart';
  await conversation.getByRole('button', { name: ['Bash', command, fr('chat.tool.completed')].join(' · '), exact: true }).tap({ timeout: 5_000 });
  for (const text of [command, 'Remove\\u200b the chart']) assert.equal(await shows(page, text), true, text);
  await page.screenshot({ path: '/shots/phone-unseen.png' });
});

test('should keep the place of who reads the lines of a file while it is written', async (t) => {
  const line = (day: number) => `day ${day}: the total of its sales`;
  const request = JSON.stringify({ file_path: 'data/days.txt', content: Array.from({ length: 90 }, (_, at) => line(at + 1)).join('\n') });
  const turn = tape('days');
  turn.user('Write one line for each day.');
  turn.emit('tool_call_start', { tool_call_id: 'w', name: 'Write', args: request.slice(0, request.indexOf('day 60') + 9) });
  const { open: answer, hold } = past();
  const { page, desk, conversation, thread, call, open } = await opened(t, turn.events, hold);
  await open('Write');
  const frame = call('Write').getByRole('group', { name: fr('chat.field.content'), exact: true });
  const place = async () => ({ top: await frame.evaluate((node) => node.scrollTop), line: (await frame.getByText(line(30), { exact: true }).boundingBox())!.y });
  const [{ x, y, width, height }, edge] = [(await frame.boundingBox())!, (await thread.boundingBox())!];
  const from = Math.min(y + height, edge.y + edge.height) - 20;
  await swipe(page, { x: x + width / 2, y: from }, { y: y + 20 - from });
  const before = await place();
  assert.ok(before.top > 200, 'the finger went down in the file');
  // What the page says by itself, above the conversation, comes meanwhile.
  answer();
  await conversation.getByText(fr('chat.olderNone'), { exact: true }).waitFor({ timeout: 5_000 });
  desk.goOn([{ type: 'tool_call_delta', streamId: 'days', sequence: turn.events.length + 1, data: { tool_call_id: 'w', delta: request.slice(request.indexOf('day 60') + 9) } }]);
  await frame.getByText(line(90), { exact: true }).waitFor({ state: 'attached', timeout: 5_000 });
  await page.screenshot({ path: '/shots/phone-being-written.png' });
  assert.deepEqual(await place(), before, 'the same line, at the same place');
  await open('Write');
  assert.equal(await frame.count(), 0);
});

test('should open the line under the finger, also when it is the last one in sight', async (t) => {
  const turn = tape('files');
  turn.user('Read each file of the report.');
  for (let at = 1; at <= 40; at++) turn.tool('file-' + at, 'Read', { file_path: `data/day-${at}.csv` }, 'day,total');
  turn.done();
  const { page, conversation, thread, call } = await opened(t, turn.events);
  const line = (at: number) => conversation.getByRole('button', { name: `Read · day-${at}.csv` });
  const latest = conversation.getByRole('button', { name: fr('chat.latest') });
  await line(40).waitFor();
  const { x, y, width, height } = (await thread.boundingBox())!;
  await swipe(page, { x: x + width / 2, y: y + height / 3 }, { y: height / 2 });
  await latest.waitFor();
  // The page is put so that one line after the other is the last one in sight, just above the edge.
  for (const at of [20, 21, 22]) {
    await line(at).evaluate((node) => node.scrollIntoView({ block: 'end' }));
    const place = (await line(at).boundingBox())!;
    await page.touchscreen.tap(place.x + place.width / 2, place.y + place.height / 2);
    await page.waitForTimeout(100);
    await page.screenshot({ path: '/shots/phone-last-line.png' });
    assert.equal(await line(at).getAttribute('aria-expanded'), 'true', `the line ${at} opens`);
    assert.ok(Math.abs((await line(at).boundingBox())!.y - place.y) < 1, 'and stays under the finger');
  }
  await latest.tap();
  await line(40).tap();
  await latest.waitFor();
  const [last, edge] = [(await line(40).boundingBox())!, (await thread.boundingBox())!];
  assert.ok(last.y + last.height <= edge.y + edge.height, 'the last line of all opens above the way back, which takes its place');
  await latest.tap();
  assert.equal(await latest.count(), 0, 'the end is on screen');
  await swipe(page, { x: x + width / 2, y: y + height / 3 }, { y: height / 2 });
  await latest.waitFor();
  await swipe(page, { x: x + width / 2, y: y + height - 80 }, { y: 120 - height });
  await latest.waitFor({ state: 'detached', timeout: 2_000 });
  await page.waitForTimeout(100);
  const end = await call('Read').last().boundingBox();
  assert.ok(Math.abs(end!.y + end!.height - y - height) < 40, 'the finger comes back there by itself: the last line takes the place of the way back');
  assert.equal(await latest.count(), 0);
});

test('should say nothing of the session while the phone is without a network', async (t) => {
  const session = await opened(t, weeklyReport());
  const { page } = session;
  const answer = page.getByText('All three checks passed.');
  await answer.waitFor();
  const asked = page.waitForEvent('requestfailed', { predicate: (request) => request.url().endsWith('/auth/session'), timeout: 5_000 });
  await cut(session, async () => {
    await page.locator('[slot=header-actions]').getByText(fr('terminal.resuming')).waitFor({ timeout: 5_000 });
    await asked;
    assert.equal(await page.getByText(fr('session.unavailable')).count(), 0);
  });
  assert.equal(await answer.isVisible(), true);
});

/** Where these words are in the conversation on screen, also when they are a part of a longer text. */
const placeOf = (page: Page, text: string) => page.evaluate((words) => {
  const walker = document.createTreeWalker(document.querySelector('#conversation')!, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const at = node.textContent!.indexOf(words);
    if (at < 0) continue;
    const range = document.createRange();
    range.setStart(node, at);
    range.setEnd(node, at + words.length);
    const { x, y } = range.getBoundingClientRect();
    return { x, y: y - document.querySelector('#conversation [role=log]')!.getBoundingClientRect().y };
  }
}, text);

test('should keep the line under the eyes of who reads when the phone comes back while Claude still writes', async (t) => {
  const line = (day: number) => `Day ${day}: what changed, and its total.`;
  const turn = tape('days');
  turn.user('Say what changed on each day.');
  const days = (from: number, to: number) => { for (let day = from; day <= to; day++) turn.emit('content_delta', { delta: `- ${line(day)}\n` }); };
  days(1, 60);
  const session = await opened(t, turn.events);
  const { page, desk, conversation, thread } = session;
  await page.waitForFunction((words) => document.querySelector('#conversation')!.textContent!.includes(words), line(60), { timeout: 5_000 });
  const { x, y, width, height } = (await thread.boundingBox())!;
  await swipe(page, { x: x + width / 2, y: y + height / 3 }, { y: height / 2 });
  await conversation.getByRole('button', { name: fr('chat.latest') }).waitFor({ timeout: 2_000 });
  const before = (await placeOf(page, line(45)))!;
  assert.ok(before.y > 0 && before.y < height, 'the line is on screen');
  // The workstation tells it again from the start, and the line that is read comes later than the ones before.
  const written = turn.events.length;
  const rest = desk.withhold(30);
  await cut(session, () => page.locator('[slot=header-actions]').getByText(fr('terminal.resuming')).waitFor({ timeout: 5_000 }));
  const places: unknown[] = [];
  for (let wait = 0; wait < 10; wait++) { places.push(await placeOf(page, line(45))); await page.waitForTimeout(100); }
  assert.deepEqual(places, Array(10).fill(before), 'while the words of before come');
  days(61, 70);
  desk.goOn([...rest, ...turn.events.slice(written)]);
  await page.waitForFunction((words) => document.querySelector('#conversation')!.textContent!.includes(words), line(70), { timeout: 5_000 });
  await page.screenshot({ path: '/shots/phone-reader-place.png' });
  assert.deepEqual(await placeOf(page, line(45)), before, 'and once the answer goes on');
});

test('should keep the lines of a long answer that the phone does not get again, and the one under the eyes of who reads', async (t) => {
  const line = (day: number) => `Day ${day}: what changed, and its total.`;
  const turn = tape('days');
  turn.user('Say what changed on each day.');
  let last = 0;
  const goOn = (days: number) => { for (const end = last + days; last < end;) turn.emit('content_delta', { delta: `- ${line(++last)}\n` }); };
  goOn(60);
  const session = await opened(t, turn.events);
  const { page, desk, conversation, thread } = session;
  const written = () => page.waitForFunction((words) => document.querySelector('#conversation')!.textContent!.includes(words), line(last), { timeout: 5_000 });
  await written();
  const { x, y, width, height } = (await thread.boundingBox())!;
  await swipe(page, { x: x + width / 2, y: y + height / 3 }, { y: height / 2 });
  await conversation.getByRole('button', { name: fr('chat.latest') }).waitFor({ timeout: 2_000 });
  const before = (await placeOf(page, line(45)))!;
  assert.ok(before.y > 0 && before.y < height, 'the line is on screen');
  // Only the last lines are told again, all after the one that is read. The workstation names their turn otherwise: it has not read its question.
  for (const name of ['days', 'its-end']) {
    const from = turn.events.length - 12;
    const told = () => turn.events.slice(from).map((event, index) => ({ ...event, streamId: name, sequence: index + 1 }));
    await cut(session, async () => {
      await page.locator('[slot=header-actions]').getByText(fr('terminal.resuming')).waitFor({ timeout: 5_000 });
      desk.share(told());
    });
    goOn(5);
    desk.goOn(told().slice(12));
    await written();
    assert.deepEqual(await placeOf(page, line(45)), before, name);
    const words = (await conversation.textContent())!;
    const times = Array.from({ length: last }, (_, day) => words.split(line(day + 1)).length - 1);
    assert.deepEqual([times, words.includes(fr('chat.gap'))], [Array(last).fill(1), false], 'each line once, and nothing is missing');
  }
  await page.screenshot({ path: '/shots/phone-reader-end.png' });
});

test('should keep the line under the eyes of who reads after a missing part, when a newer reading brings this part', async (t) => {
  const line = (day: number) => `Day ${day}: what changed, and its total.`;
  /** These days as one answer of the workstation, under the name that it gives to it. */
  const days = (name: string, from: number, to: number) => {
    const turn = tape(name);
    for (let day = from; day <= to; day++) turn.emit('content_delta', { delta: `- ${line(day)}\n` });
    return turn.events;
  };
  const session = await opened(t, days('first', 1, 60));
  const { page, desk, conversation, thread } = session;
  const written = (day: number) => page.waitForFunction((words) => document.querySelector('#conversation')!.textContent!.includes(words), line(day), { timeout: 5_000 });
  const again = (events: readonly ChatEvent[]) => cut(session, async () => {
    await page.locator('[slot=header-actions]').getByText(fr('terminal.resuming')).waitFor({ timeout: 5_000 });
    desk.share(events);
  });
  await written(60);
  await again(days('end', 71, 130));
  await written(130);
  assert.equal(await conversation.getByText(fr('chat.gap')).count(), 1);
  const { x, y, width, height } = (await thread.boundingBox())!;
  await swipe(page, { x: x + width / 2, y: y + height / 3 }, { y: height / 2 });
  await conversation.getByRole('button', { name: fr('chat.latest') }).waitFor({ timeout: 2_000 });
  const before = (await placeOf(page, line(115)))!;
  assert.ok(before.y > 0 && before.y < height, 'the line is on screen');
  await again(days('whole', 50, 135));
  await written(135);
  // What said that a part is missing is gone from above it, and a browser scrolls by whole pixels alone.
  assert.ok(Math.abs((await placeOf(page, line(115)))!.y - before.y) < 1, 'the line stays under their eyes');
  const words = (await conversation.textContent())!;
  const times = Array.from({ length: 135 }, (_, day) => words.split(line(day + 1)).length - 1);
  assert.deepEqual([times, words.includes(fr('chat.gap'))], [Array(135).fill(1), false], 'each line once, and nothing is missing');
});

test('should leave the terminal to a person who types there when its conversation is known only then', async (t) => {
  let come = () => {};
  const known = new Promise<void>((resolve) => { come = resolve; });
  const { page, desk, conversation, confirmPasskey } = await opened(t, weeklyReport(),
    (ready) => ready.route('**/bootstrap*', async (route) => { await known; await route.continue(); }));
  const popup = page.waitForEvent('popup', { timeout: 5_000 });
  await page.getByRole('button', { name: fr('control.take'), exact: true }).tap();
  await confirmPasskey(await popup);
  const bar = page.locator('[slot=header-actions]');
  await bar.getByText(fr('control.granted')).waitFor({ timeout: 5_000 });
  const terminal = page.locator('#terminal-output');
  await terminal.tap();
  await page.keyboard.type('make ');
  come();
  await conversation.getByText('All three checks passed.').waitFor({ state: 'attached', timeout: 5_000 });
  await page.keyboard.type('chart');
  await page.screenshot({ path: '/shots/phone-conversation-ready.png', animations: 'disabled' });
  assert.deepEqual([await terminal.isVisible(), await conversation.isVisible()], [true, false], 'the terminal is not taken away');
  assert.equal(await bar.getByText(fr('pane.chatReady')).isVisible(), true, 'and the page says that the conversation is there');
  while (desk.typed().length < 'make chart'.length) await desk.next('term.in');
  assert.equal(desk.typed(), 'make chart');
  await page.getByRole('button', { name: fr('pane.conversation'), exact: true }).tap();
  await conversation.getByText('All three checks passed.').waitFor({ timeout: 2_000 });
});

// The site of this repository has no route for older messages: in both tests, its own 404 answers.
for (const [length, lines] of [['that fits on the screen', 1], ['that scrolls', 60]] as const) {
  test('should say by itself, once, what cannot be read above a conversation ' + length, async (t) => {
    const before = tape('before');
    before.user('List the files of the report.');
    before.words('One file for each day of the year.\n'.repeat(lines));
    before.done();
    const { open, hold } = past();
    const { page, conversation, thread } = await opened(t, [...before.events, ...tape('short').events], hold);
    await page.getByText('One file for each day of the year.').waitFor();
    const { x, y, width, height } = (await thread.boundingBox())!;
    const above = () => thread.evaluate((node) => node.scrollTop);
    for (let gesture = 0; gesture < 8 && await above() > 0; gesture++) await swipe(page, { x: x + width / 2, y: y + 20 }, { y: height - 60 });
    const first = page.getByText('List the files of the report.');
    const reading = await first.boundingBox();
    open();
    const said = conversation.getByText('ne peuvent pas être lus ici');
    await said.waitFor({ timeout: 5_000 });
    const place = (await said.boundingBox())!;
    await page.screenshot({ path: `/shots/phone-older-${lines}.png` });
    assert.ok(place.y >= y && place.y + place.height <= y + height, 'under the eyes of who is at the top');
    assert.deepEqual(await first.boundingBox(), reading, 'and no line moves when it comes');
    assert.equal(await said.count(), 1);
    assert.equal(await conversation.getByRole('button', { name: /[Mm]essages précédents/ }).count(), 0, 'no button that can only fail');
  });
}

/** The end of what Claude asks: the workstation never says how it was answered. */
const answeredThere = (events: readonly ChatEvent[]) =>
  ({ type: 'status', streamId: 'report', sequence: events.length + 1, data: { state: 'approval_resolved', displayId: 'save', outcome: 'cancelled' } }) as ChatEvent;
const ASKS = 'Claude demande ton accord';
const QUESTION = 'Do you want to create weekly.svg?\r\n> 1. Yes\r\n  2. Yes, for this whole session\r\n  3. No, and tell Claude what to do';
const written = (page: Page, words: string) => page.locator('.xterm-rows > div', { hasText: words });
/** What the bars of a browser leave of the screen of a phone. */
const short = (page: Page) => page.setViewportSize({ width: PHONE.viewport.width, height: 740 });
/** Whether it is on the screen from its top to its bottom, and not only in the page. */
const inSight = (part: Locator) => part.evaluate((node) => new Promise<boolean>((resolve) => {
  new IntersectionObserver(([{ boundingClientRect, intersectionRect }], observer) => {
    observer.disconnect();
    resolve(intersectionRect.width > 0 && intersectionRect.height > boundingClientRect.height - 1);
  }).observe(node);
}));
/** Chromium does this at times: once a window opens, the page hears of no size that changes in the same gesture. Here, always. */
const deaf = (page: Page) => page.evaluate(() => {
  const { ResizeObserver: Observer, open } = window;
  let opened = false;
  window.open = (...all) => { opened = true; return open.apply(window, all); };
  window.ResizeObserver = class extends Observer {
    constructor(heard: ResizeObserverCallback) { super((...all) => { if (!opened) heard(...all); }); }
  };
});

test('should say what Claude asks, lead to the terminal with control in one tap, and leave nothing once it is answered', async (t) => {
  const events = saveReport();
  const { page, desk, conversation, confirmPasskey } = await opened(t, events, async (ready) => { await short(ready); await deaf(ready); });
  const request = conversation.getByRole('group', { name: ASKS, exact: true });
  await request.waitFor({ timeout: 5_000 });
  assert.deepEqual((await request.innerText()).split(/\n+/), [ASKS, 'Create the weekly sales chart?', 'reports/weekly.svg', 'Répondre dans le terminal']);
  await page.screenshot({ path: '/shots/phone-request.png', animations: 'disabled' });

  desk.output('Saving the chart.\r\n'.repeat(30) + QUESTION);
  const popup = page.waitForEvent('popup', { timeout: 5_000 });
  await request.getByRole('button').tap();
  await page.locator('#terminal-output').waitFor({ timeout: 2_000 });
  await confirmPasskey(await popup);
  const yes = page.getByRole('button', { name: '1', exact: true });
  await yes.and(page.locator(':enabled')).waitFor({ timeout: 5_000 });
  await page.screenshot({ path: '/shots/phone-request-terminal.png', animations: 'disabled' });
  const last = page.getByRole('button', { name: fr('key.enter'), exact: true });
  for (const [what, part] of Object.entries({ 'first choice': written(page, '1. Yes'), 'last choice': written(page, '3. No'), 'first key': yes, 'last key': last })) {
    assert.equal(await inSight(part), true, what + ' in sight, without another gesture');
  }
  await yes.tap();
  const { dataB64 } = await desk.next('term.in');
  assert.equal(Buffer.from(String(dataB64), 'base64').toString(), '1', 'then one key answers');

  assert.equal(await conversation.isVisible(), false);
  desk.goOn([answeredThere(events)]);
  await conversation.waitFor({ timeout: 5_000 });
  await page.screenshot({ path: '/shots/phone-request-answered.png', animations: 'disabled' });
  assert.equal(await page.locator('#terminal-output').isVisible(), false, 'the conversation is back by itself');
  assert.equal(await request.count(), 0);
  assert.doesNotMatch(await conversation.innerText(), /Décision|annulée|reports\/weekly\.svg/, 'nothing stays in its place');
  assert.equal(await conversation.getByRole('textbox').evaluate((node) => node === document.activeElement), false, 'nor opens the keyboard');
});

test('should lead to the question also from the lines that a person went to above it', async (t) => {
  const { page, desk, conversation } = await opened(t, saveReport(), short);
  const answer = conversation.getByRole('group', { name: ASKS, exact: true }).getByRole('button');
  await answer.waitFor({ timeout: 5_000 });
  desk.output('Saving the chart.\r\n'.repeat(120) + QUESTION);
  await page.getByRole('button', { name: fr('pane.terminal'), exact: true }).tap();
  await written(page, '1. Yes').waitFor({ timeout: 2_000 });
  const screen = page.locator('#terminal-output');
  const { x, y, width } = (await screen.boundingBox())!;
  for (const by of [{ y: 240 }, { x: -240 }]) await swipe(page, { x: x + 0.8 * width, y: y + 60 }, by);
  const end = page.getByRole('button', { name: fr('terminal.toEnd'), exact: true });
  await end.waitFor({ timeout: 2_000 });
  await page.getByRole('button', { name: fr('pane.conversation'), exact: true }).tap();
  await answer.tap();
  await written(page, '1. Yes').waitFor({ timeout: 2_000 });
  assert.equal(await inSight(written(page, '1. Yes')), true);
  assert.equal(await screen.evaluate((node) => node.scrollLeft), 0, 'from its first letter');
  assert.equal(await end.isVisible(), false);
});

/** A request on a short phone, and its question in the terminal. */
async function asking(t: TestContext) {
  const session = await opened(t, saveReport(), short);
  const { page, desk, conversation } = session;
  const request = conversation.getByRole('group', { name: ASKS, exact: true }).getByRole('button');
  await request.waitFor({ timeout: 5_000 });
  desk.output('Saving the chart.\r\n'.repeat(30) + QUESTION);
  const key = page.getByRole('button', { name: '1', exact: true });
  const offer = (name: MessageKey) => page.locator('[slot=header-actions]').getByRole('button', { name: fr(name), exact: true });
  return {
    ...session, request, key, offer,
    /** The first tap on the request opens the window of the passkey too. */
    async answer() {
      const popup = page.waitForEvent('popup', { timeout: 5_000 });
      await request.tap();
      return popup;
    },
    /** The keys are closed. Why, the question and the button that opens them are in sight, without another gesture. */
    async closed(why: MessageKey, button?: MessageKey) {
      const said = page.locator('#terminal-panel').getByText(fr(why).replace('{button}', button ? fr(button) : ''), { exact: true });
      await said.waitFor({ timeout: 5_000 });
      await page.screenshot({ path: `/shots/phone-${why.replaceAll('.', '-')}.png`, animations: 'disabled' });
      for (const [what, part] of Object.entries({
        why: said, 'first choice': written(page, '1. Yes'), 'last choice': written(page, '3. No'), ...(button ? { button: offer(button) } : {}),
      })) assert.equal(await inSight(part), true, what + ' in sight');
      assert.equal(await key.isDisabled(), true);
    },
    /** One key answers. All of them are in sight under the question, and nothing speaks of closed keys any more. */
    async open() {
      await key.and(page.locator(':enabled')).waitFor({ timeout: 5_000 });
      assert.doesNotMatch(await page.locator('#terminal-panel').innerText(), /Touches fermées/);
      const last = page.getByRole('button', { name: fr('key.enter'), exact: true });
      for (const [what, part] of Object.entries({ 'last choice': written(page, '3. No'), 'first key': key, 'last key': last })) {
        assert.equal(await inSight(part), true, what + ' in sight again');
      }
      await key.tap();
      const { dataB64 } = await desk.next('term.in');
      assert.equal(Buffer.from(String(dataB64), 'base64').toString(), '1');
    },
  };
}

test('should leave the person in the terminal when their finger moved its lines after the answer', async (t) => {
  const { page, desk, conversation, key, answer, confirmPasskey } = await asking(t);
  await confirmPasskey(await answer());
  await key.and(page.locator(':enabled')).tap({ timeout: 5_000 });
  await desk.next('term.in');
  const screen = page.locator('#terminal-output');
  const { x, y, width } = (await screen.boundingBox())!;
  desk.goOn([answeredThere(saveReport())]);
  await swipe(page, { x: x + 0.8 * width, y: y + 60 }, { x: -160 });
  // Longer than the page waits before it goes back by itself.
  await page.waitForTimeout(1_500);
  assert.deepEqual([await screen.isVisible(), await conversation.isVisible()], [true, false]);
  await page.getByRole('button', { name: fr('pane.conversation'), exact: true }).tap();
  assert.equal(await conversation.getByRole('group', { name: ASKS, exact: true }).count(), 0, 'the request was over');
});

test('should say in doubt what comes before an answer, next to the keys, and which button opens them', async (t) => {
  const { page, desk, request, offer, answer, closed, open, confirmPasskey } = await asking(t);
  await confirmPasskey(await answer());
  desk.says.key = 'uncertain';
  await open();
  await offer('control.checked').waitFor({ timeout: 5_000 });
  await page.getByRole('button', { name: fr('pane.conversation'), exact: true }).tap();
  await page.screenshot({ path: '/shots/phone-doubt-conversation.png', animations: 'disabled' });
  assert.deepEqual([await offer('control.checked').isVisible(), await offer('terminal.close').isVisible()], [true, false], 'the way out alone');
  await request.tap();
  await closed('terminal.keys.check', 'control.checked');
  desk.says.key = 'applied';
  await offer('control.checked').tap();
  await open();
});

test('should say that another one has control, next to the keys, and which button asks for it again', async (t) => {
  const { page, desk, offer, answer, closed, open, confirmPasskey } = await asking(t);
  desk.says.control = 'refused-held';
  await confirmPasskey(await answer());
  await closed('terminal.keys.take', 'control.take');
  assert.equal(await page.getByText(fr('control.refused-held')).first().isVisible(), true, 'who has it is said on top');
  desk.says.control = 'granted';
  await offer('control.take').tap();
  await open();
});

for (const view of ['conversation', 'terminal']) test(`should offer to start over above the ${view} to who comes back to the page while the window of the passkey is still open`, async (t) => {
  const { page, desk, provider, conversation, confirmPasskey } = await opened(t, weeklyReport(), short);
  // Before it is known, whoever takes control stays in the terminal, and the bar says more than the words of the passkey.
  await conversation.getByText('All three checks passed.').waitFor({ timeout: 5_000 });
  // A window that shows something else than the pages of the provider stays bound to this one, which waits for it.
  provider.cuts = false;
  const bar = page.locator('[slot=header-actions]');
  const field = (name: MessageKey) => conversation.getByRole('button', { name: fr(name), exact: true });
  const text = view === 'conversation' ? 'Then the month' : '';
  if (text) await conversation.getByRole('textbox').fill(text);
  else await bar.getByRole('button', { name: fr('pane.terminal'), exact: true }).tap();
  const take = text ? field('terminal.takeSend') : bar.getByRole('button', { name: fr('control.take'), exact: true });
  const passkey = async () => {
    const popup = page.waitForEvent('popup', { timeout: 5_000 });
    await take.tap({ timeout: 2_000 });
    return popup;
  };
  const left = await passkey();
  await left.getByRole('button', { name: 'Passkey', exact: true }).waitFor({ timeout: 5_000 });
  await bar.getByText(fr('stepUp.pending'), { exact: true }).waitFor({ timeout: 5_000 });
  // The person is at the passkey.
  await (text ? field('control.requesting') : take.and(page.locator(':disabled'))).waitFor({ timeout: 2_000 });
  // What the browser of a phone says of a tab that comes to the front: here, each page always has it.
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange', { bubbles: true })));
  const said = bar.getByText(fr('stepUp.detached'), { exact: true });
  await said.waitFor({ timeout: 2_000 });
  await page.screenshot({ path: `/shots/phone-passkey-back-${view}.png`, animations: 'disabled' });
  assert.deepEqual([await inSight(said), await inSight(take)], [true, true]);
  const closed = left.waitForEvent('close', { timeout: 5_000 });
  const again = await passkey();
  await closed;
  await confirmPasskey(again);
  await (text ? conversation.getByText(fr('chat.applied')) : bar.getByText(fr('control.granted'))).waitFor({ timeout: 5_000 });
  assert.equal(desk.typed(), text && text + '\r', 'what waited for control leaves once');
});

test('should say that a stop never left when its control does not come, and who has it', async (t) => {
  const turn = tape('go');
  turn.user('Count the sales.');
  turn.words('I am reading the file.');
  const { page, desk, conversation, confirmPasskey } = await opened(t, turn.events, short);
  desk.says.control = 'refused-held';
  const popup = page.waitForEvent('popup', { timeout: 5_000 });
  await conversation.getByRole('button', { name: fr('chat.takeStop'), exact: true }).tap({ timeout: 5_000 });
  await confirmPasskey(await popup);
  const said = conversation.getByText(fr('chat.stopUnsent'));
  await said.waitFor({ timeout: 5_000 });
  await page.screenshot({ path: '/shots/phone-stop-unsent.png', animations: 'disabled' });
  const who = page.locator('[slot=header-actions]').getByText(fr('control.refused-held'));
  assert.deepEqual([await inSight(said), await who.isVisible(), desk.typed()], [true, true, '']);
});

async function retake(t: TestContext, reply: 'granted' | 'refused-held') {
  const session = await asking(t);
  const { page, desk, key, offer, answer, confirmPasskey } = session;
  await confirmPasskey(await answer());
  await key.and(page.locator(':enabled')).waitFor({ timeout: 5_000 });
  const bar = page.locator('[slot=header-actions]');
  await cut(session, () => bar.getByText(fr('terminal.resuming')).waitFor({ timeout: 5_000 }));
  desk.says.control = reply;
  const popup = page.waitForEvent('popup', { timeout: 5_000 });
  await offer('control.takeAgain').and(page.locator(':enabled')).tap({ timeout: 2_000 });
  const passkey = await popup;
  assert.equal(await key.isDisabled(), true, 'the new connection still needs its passkey');
  await confirmPasskey(passkey);
  return { ...session, bar };
}

test('should take control back on the first tap and passkey confirmation after the phone reconnects', async (t) => {
  const { bar, desk, open } = await retake(t, 'granted');
  await bar.getByText(fr('control.granted')).waitFor({ timeout: 5_000 });
  assert.equal(desk.typed(), '');
  await open();
  assert.equal(desk.typed(), '1', 'only the new tap answers the question');
});

test('should explain a held control refusal after the phone reconnects and offer another try', async (t) => {
  const { page, bar, desk, key, offer } = await retake(t, 'refused-held');
  await bar.getByText(fr('control.refused-kept')).waitFor({ timeout: 5_000 });
  await page.screenshot({ path: '/shots/phone-control-kept.png', animations: 'disabled' });
  assert.equal(await key.isDisabled(), true);
  assert.equal(desk.typed(), '');
  assert.equal(await offer('control.takeAgain').isEnabled(), true);
});

test('should say that the keys wait for the terminal, next to them, when the workstation leaves during the passkey step', async (t) => {
  const { desk, answer, closed } = await asking(t);
  await answer();
  desk.drop();
  await closed('terminal.keys.wait');
});

/** A terminal under control, whose program writes more than what gets here: the workstation takes its keys no more, and tells why later. */
async function flooded(t: TestContext, kind: 'recent' | 'older') {
  const { page, desk, confirmPasskey } = await opened(t, undefined, short);
  const bar = page.locator('[slot=header-actions]');
  const popup = page.waitForEvent('popup', { timeout: 5_000 });
  await bar.getByRole('button', { name: fr('control.take'), exact: true }).tap({ timeout: 5_000 });
  await confirmPasskey(await popup);
  const panel = page.locator('#terminal-panel');
  const key = (name: string, state = 'enabled') => panel.getByRole('button', { name, exact: true }).and(page.locator(':' + state));
  await key('Tab').waitFor({ timeout: 5_000 });
  desk.output('One more line.\r\n');
  await written(page, 'One more line.').waitFor({ timeout: 2_000 });
  const { tell, screen } = desk.repair(400, kind);
  return {
    page, desk, key, said: (message: MessageKey) => panel.getByText(fr(message), { exact: true }),
    async tell() { tell(); await key('Tab', 'disabled').waitFor({ timeout: 2_000 }); },
    /** Its screen comes. One key more goes through the site with its number, under the same control. */
    async goesOn(number: number) {
      screen('The last line.\r\n');
      await written(page, 'The last line.').waitFor({ timeout: 2_000 });
      await bar.getByText(fr('control.granted')).waitFor({ timeout: 2_000 });
      await key('Tab').tap({ timeout: 2_000 });
      const { inSeq, epoch } = await desk.next('term.in', ({ dataB64 }) => dataB64 === 'CQ==');
      assert.deepEqual([inSeq, epoch], [number, 1]);
    },
  };
}

test('should take a Ctrl-C alone in an endless scroll, and need no control again for it nor after it', async (t) => {
  const { page, desk, key, said, tell, goesOn } = await flooded(t, 'recent');
  await page.locator('#terminal-output').tap();
  await page.keyboard.type('l');
  const lost = said('terminal.inputMissed');
  await lost.waitFor({ timeout: 2_000 });
  await key('Tab', 'disabled').waitFor({ timeout: 2_000 });
  const panel = page.locator('#terminal-panel');
  await panel.getByRole('textbox', { name: fr('terminal.sendLine'), exact: true }).fill('yes');
  // The program goes on: none of its lines opens a key, nor the way of a text that nobody would read there.
  for (const line of ['It scrolls.', 'It scrolls on.', 'It never ends.']) {
    desk.output(line + '\r\n');
    await written(page, line).waitFor({ timeout: 2_000 });
    assert.deepEqual([await key('Tab').count(), await key('Ctrl-C').count(), await key(fr('terminal.send'), 'disabled').count()], [0, 1, 1], line);
  }
  await page.screenshot({ path: '/shots/phone-endless.png', animations: 'disabled' });
  assert.equal(await inSight(lost), true);
  await key('Ctrl-C').tap({ timeout: 2_000 });
  await tell();
  await page.locator('#terminal-output').tap();
  await page.keyboard.type('stop\r');
  await page.keyboard.press('Control+c');
  await desk.next('term.in', ({ inSeq }) => inSeq === 3);
  await page.screenshot({ path: '/shots/phone-repair.png', animations: 'disabled' });
  assert.equal(desk.typed(), '\x03\x03', 'its button, then the keyboard');
  await goesOn(4);
});

test('should lose the Ctrl-C alone, and say so, when an older workstation refuses it', async (t) => {
  const { page, desk, key, said, tell, goesOn } = await flooded(t, 'older');
  await tell();
  await key('Ctrl-C').tap({ timeout: 2_000 });
  const lost = said('terminal.interruptRefused');
  await lost.waitFor({ timeout: 2_000 });
  await page.screenshot({ path: '/shots/phone-repair-refused.png', animations: 'disabled' });
  assert.deepEqual([await inSight(lost), await key('Ctrl-C').count(), desk.typed()], [true, 1, '']);
  await goesOn(2);
});

test('should keep the text of the terminal when a question comes before control, and say so', async (t) => {
  const events = saveReport();
  const { page, desk, confirmPasskey } = await opened(t, events.slice(0, -1), short);
  await page.getByRole('button', { name: fr('pane.terminal'), exact: true }).tap();
  desk.output('Saving the chart.\r\n'.repeat(30));
  await written(page, 'Saving the chart.').first().waitFor({ timeout: 2_000 });
  const panel = page.locator('#terminal-panel');
  const field = panel.getByRole('textbox', { name: fr('terminal.sendLine'), exact: true });
  await field.fill('Then send it to the team');
  const popup = page.waitForEvent('popup', { timeout: 5_000 });
  await panel.getByRole('button', { name: fr('terminal.takeSend'), exact: true }).tap();
  desk.output(QUESTION);
  desk.goOn(events.slice(-1));
  await page.locator('#main-panel').getByText(/1 en attente/).waitFor({ timeout: 5_000 });
  await confirmPasskey(await popup);
  const said = panel.getByText(fr('terminal.send.asked'), { exact: true });
  await said.waitFor({ timeout: 5_000 });
  await page.screenshot({ path: '/shots/phone-question-first.png', animations: 'disabled' });
  assert.deepEqual([desk.count('term.in'), await field.inputValue()], [0, 'Then send it to the team']);
  for (const [what, part] of Object.entries({ words: said, field, 'first choice': written(page, '1. Yes'), 'last choice': written(page, '3. No') })) {
    assert.equal(await inSight(part), true, what + ' in sight');
  }
  await panel.getByRole('button', { name: fr('terminal.send'), exact: true }).tap();
  const { dataB64 } = await desk.next('term.in');
  assert.equal(Buffer.from(String(dataB64), 'base64').toString(), 'Then send it to the team', 'who sends it now has seen the question');
});

test('should keep the text of the terminal when the site tells a question that the screen does not show yet', async (t) => {
  const session = await opened(t, weeklyReport(), short);
  const { page, desk, conversation, confirmPasskey } = session;
  await conversation.getByText('All three checks passed.').waitFor({ timeout: 5_000 });
  await page.getByRole('button', { name: fr('pane.terminal'), exact: true }).tap();
  desk.output('Ready.\r\n');
  await written(page, 'Ready.').waitFor({ timeout: 2_000 });
  const panel = page.locator('#terminal-panel');
  const field = panel.getByRole('textbox', { name: fr('terminal.sendLine'), exact: true });
  const send = (name: MessageKey) => panel.getByRole('button', { name: fr(name), exact: true }).and(page.locator(':enabled')).tap({ timeout: 5_000 });
  await field.fill('Then send it to the team');
  // After a cut the site tells the turn of the question first: the page waits for the turn that its screen ends with.
  const said = (...stories: (readonly ChatEvent[])[]) => ({ cursor: 'c1', events: [
    { streamId: 'view:1', eventType: 'status', sequence: 1, data: capabilities },
    ...stories.flatMap((story) => pageOf(story).map((event, at) => ({ ...event, sequence: at + 1 }))),
  ] });
  const tellings = [said(saveReport()), said(weeklyReport(), saveReport())];
  let again = () => {};
  await page.route('**/bootstrap*', (route) => route.fulfill({ json: tellings.shift() }));
  await page.route('**/stream*', async (route) => {
    await new Promise<void>((resolve) => { again = resolve; });
    await route.fulfill({ contentType: 'text/event-stream', body: 'event: stream_ready\ndata: {"data":{"resync":true}}\n\n' });
  });
  await cut(session, () => page.locator('[slot=header-actions]').getByText(fr('terminal.resuming')).waitFor({ timeout: 5_000 }));
  const popup = page.waitForEvent('popup', { timeout: 5_000 });
  await send('terminal.takeSend');
  await confirmPasskey(await popup);
  await page.locator('[slot=header-actions]').getByText(fr('control.granted')).waitFor({ timeout: 5_000 });
  const kept = panel.getByText(fr('terminal.send.asked'), { exact: true });
  await page.screenshot({ path: '/shots/phone-question-unseen.png', animations: 'disabled' });
  assert.deepEqual([desk.count('term.in'), await field.inputValue()], [0, 'Then send it to the team']);
  assert.equal(await inSight(kept), true);
  again();
  await conversation.getByText('Save the chart in the reports folder.').waitFor({ state: 'attached', timeout: 5_000 });
  await send('terminal.send');
  const { dataB64 } = await desk.next('term.in');
  assert.equal(Buffer.from(String(dataB64), 'base64').toString(), 'Then send it to the team', 'the page shows the question now');
});

test('should keep the answer to a long request in reach, and all of its text', async (t) => {
  // As long as the workstation sends them.
  const long = (text: string) => text.repeat(150).slice(0, 2_990) + ' LAST WORD';
  const [command, detail] = [long('make chart DAY=1 && '), long('Draw one chart for each day. ')];
  const { page, conversation } = await opened(t, saveReport({ toolName: 'Bash', target: command, detail }), short);
  const request = conversation.getByRole('group', { name: ASKS, exact: true });
  await request.waitFor({ timeout: 5_000 });
  await page.screenshot({ path: '/shots/phone-request-long.png', animations: 'disabled' });
  assert.equal(await inSight(request), true, 'from its title to its button');
  for (const [text, part] of [[detail, request.getByText('Draw one chart')], [command, request.locator('pre')]] as const) {
    assert.equal(await part.textContent(), text);
    const { x, y, width, height } = (await part.boundingBox())!;
    await swipe(page, { x: x + width / 2, y: y + height - 10 }, { y: 20 - height });
    assert.ok(await part.evaluate((node) => node.scrollTop) > height / 2, 'a finger goes on reading it');
  }
  assert.equal(await inSight(request), true, 'and moves nothing else');
});

test('should say where the rest of a plan is, next to the way there, when the workstation cuts it', async (t) => {
  // Of a plan it sends 3,000 bytes, then the name of the tool in place of a reason.
  const plan = Array.from({ length: 99 }, (_, at) => `${at + 1}. Draw the chart of day ${at + 1}.`).join('\n').slice(0, 2_850) + '…';
  const { page, conversation } = await opened(t, saveReport({ toolName: 'ExitPlanMode', detail: 'ExitPlanMode', target: plan }), short);
  const request = conversation.getByRole('group', { name: fr('chat.ask.plan').replace('{agent}', 'Claude'), exact: true });
  await request.waitFor({ timeout: 5_000 });
  await page.screenshot({ path: '/shots/phone-plan-cut.png', animations: 'disabled' });
  const said = await request.innerText();
  assert.deepEqual(said.split(/\n+/).slice(-2), [fr('chat.ask.cut'), fr('chat.ask.terminal')]);
  assert.doesNotMatch(said, /ExitPlanMode/);
  assert.equal(await inSight(request), true, 'from its title to its button');
});

test('should show no request while the link is cut: nobody knows whether it still waits', async (t) => {
  const events = saveReport();
  const session = await opened(t, events);
  const { page, desk, conversation } = session;
  const request = conversation.getByRole('group', { name: ASKS, exact: true });
  await request.waitFor({ timeout: 5_000 });
  await cut(session, async () => {
    await page.locator('.remote-state').getByText(fr('chat.feed.offline')).waitFor({ timeout: 5_000 });
    assert.equal(await request.count(), 0);
    assert.doesNotMatch(await page.locator('#main-panel').innerText(), /1 en attente/);
  });
  await request.waitFor({ timeout: 5_000 });
  await cut(session, async () => { desk.goOn([answeredThere(events)]); await request.waitFor({ state: 'detached', timeout: 5_000 }); });
  await page.locator('.remote-state').getByText(fr('chat.feed.offline')).waitFor({ state: 'hidden', timeout: 5_000 });
  await page.waitForTimeout(500);
  assert.equal(await request.count(), 0, 'it was answered meanwhile');
});

test('should offer no older messages when nothing came before', async (t) => {
  const { page, conversation } = await opened(t, weeklyReport(), async (ready) => {
    await ready.route('**/api/v1/chat/sessions/*/history*', (route) => route.fulfill({ json: { events: [], before: null, partial: false } }));
    await ready.evaluate(() => {
      Object.assign(window, { offered: 0 });
      new MutationObserver(() => {
        const texts = [...document.querySelectorAll('#conversation button')].map((node) => node.textContent ?? '');
        if (texts.some((text) => /précédents/.test(text))) (window as unknown as { offered: number }).offered++;
      }).observe(document.body, { childList: true, characterData: true, subtree: true });
    });
  });
  const answered = page.waitForResponse('**/history*', { timeout: 5_000 });
  await page.getByText('All three checks passed.').waitFor();
  await answered;
  await page.waitForTimeout(500);
  assert.equal(await page.evaluate(() => (window as unknown as { offered: number }).offered), 0, 'not even for a moment');
  assert.doesNotMatch(await conversation.innerText(), /ne peuvent pas être lus/);
});

test('should show that older messages did not come, also after a cut, and load them on a tap', async (t) => {
  const friday = tape('friday');
  friday.user('Which report goes out on Friday?');
  friday.words('The weekly sales, with one chart.');
  friday.done();
  const [question, ...answer] = weeklyReport();
  let down = true;
  const { open, answered } = past();
  const session = await opened(t, [question], (page) => page.route('**/api/v1/chat/sessions/*/history*', async (route) => {
    await answered;
    await route.fulfill(down ? { status: 503 } : { json: { events: pageOf(friday.events), before: null, partial: false } });
  }));
  const { page, thread, conversation, desk } = session;
  const asked = conversation.getByText('Fix the weekly total and show me the chart.');
  await asked.waitFor();
  const reading = await asked.boundingBox();
  open();
  const again = conversation.getByRole('button', { name: fr('chat.olderFailed'), exact: true });
  await again.waitFor({ timeout: 5_000 });
  assert.deepEqual(await asked.boundingBox(), reading, 'no line moves when the page says so');
  desk.goOn(answer);
  await conversation.getByText('All three checks passed.').waitFor({ timeout: 5_000 });
  await cut(session, () => page.locator('.remote-state').getByText(fr('chat.feed.offline')).waitFor({ timeout: 5_000 }));
  await again.waitFor({ timeout: 5_000 });
  down = false;
  await again.tap();
  await conversation.getByText('Which report goes out on Friday?').waitFor({ timeout: 5_000 });
  assert.equal(await conversation.getByRole('button', { name: /[Mm]essages précédents/ }).count(), 0, 'its first message is on screen');
  const empty = await thread.evaluate((log) => {
    log.scrollTop = 0;
    return log.querySelector('article')!.getBoundingClientRect().top - log.getBoundingClientRect().top;
  });
  await page.screenshot({ path: '/shots/phone-first-of-all.png', animations: 'disabled' });
  assert.ok(empty < 20, `nothing empty above it: ${empty} px`);
});

test('should say which session is not shared any more when the phone goes back to the list', async (t) => {
  const { page, desk, conversation } = await opened(t, weeklyReport(), short);
  await conversation.getByText('All three checks passed.').waitFor({ timeout: 5_000 });
  desk.withdraw('shell-1');
  await page.getByText(fr('sessions.gone').replace('{name}', name), { exact: true }).waitFor({ timeout: 5_000 });
  await page.screenshot({ path: '/shots/phone-session-gone.png', animations: 'disabled' });
  assert.equal(await conversation.isVisible(), false);
});

/** Once the page is there again, each row has what its workstation says of it: the site does not relay it yet. */
async function relay(page: Page, rows: Record<string, object>) {
  await page.addInitScript((told) => {
    const parse = JSON.parse;
    JSON.parse = (text, reviver) => {
      const value = parse(text, reviver);
      if (value?.t === 'cat.snapshot.part') for (const row of value.rows) Object.assign(row, told[row.sid]);
      return value;
    };
  }, rows);
  await page.reload();
}

test('should show only the name of a session at work, what it does, its two views and one field around its conversation, on a phone of 360 px', async (t) => {
  // The words of the approved drawing: the sides and the heights below are its own.
  const turn = tape('week');
  turn.user('Le total de la semaine est faux. Corrige-le et montre-moi le graphique.');
  turn.words('L’export oublie le lundi. Je vérifie les données et je corrige la période.');
  turn.tool('read', 'Read', { file_path: 'ventes.csv' }, 'jour,total');
  turn.tool('edit', 'Edit', { file_path: 'semaine.ts', old_string: 'rows.slice(-6)', new_string: 'rows.slice(-7)' }, 'OK');
  turn.tool('test', 'Bash', { command: 'make test-export RAPPORT=semaine' }, '3 passed');
  turn.words('Les sept jours font 1 284 ventes. Les trois vérifications passent.');
  turn.done();
  const { page, desk, conversation } = await unspoken(t, async (ready) => {
    await ready.setViewportSize({ width: 360, height: 800 });
    await relay(ready, { 'shell-1': { summary: { activity: 'working' } } });
  });
  // The page sees the first question come: nothing was said before it, and nothing keeps a place above it.
  const [question, ...answer] = turn.events;
  desk.share([question]);
  await conversation.getByText('Le total de la semaine est faux.').waitFor({ timeout: 5_000 });
  desk.goOn(answer);
  await conversation.getByText('Les trois vérifications passent.').waitFor({ timeout: 5_000 });
  const bar = page.locator('[slot=header-actions]');
  const [title, work, tabs] = [bar.locator('strong'), bar.getByText(fr('work.working')), bar.getByRole('group')];
  await work.waitFor({ timeout: 5_000 });
  await page.screenshot({ path: '/shots/phone-conversation-360.png', animations: 'disabled' });
  const buttons = await bar.getByRole('button').evaluateAll((all) => all.map((button) => button.getAttribute('aria-label') ?? button.textContent));
  assert.deepEqual(buttons, [fr('sessions.back'), fr('pane.conversation'), fr('pane.terminal')], 'nothing else above it');
  assert.equal(await conversation.getByRole('textbox').getAttribute('placeholder'), 'Message à Claude');

  const field = conversation.locator('st-chat-composer');
  const sides = async (part: Locator) => {
    const { x, y, width, height } = (await part.boundingBox())!;
    const [left, top, right, bottom] = [x, y, x + width, y + height].map(Math.round);
    return { left, top, right, bottom };
  };
  const [back, views, asked, writes, send] = await Promise.all(
    [bar.getByRole('button').first(), tabs, conversation.locator('.st-chatMessage__bubble').first(), field, field.getByRole('button')].map(sides));
  assert.deepEqual([views.left, views.right, asked.right, writes.left, writes.right], [12, 348, 348, 12, 348], 'the same sides from top to bottom');
  assert.deepEqual([views.bottom <= 158, asked.top <= 174, writes.top, writes.bottom], [true, true, 728, 784], 'the conversation has the rest');
  for (const { left, top, right, bottom } of [back, send]) assert.deepEqual([right - left, bottom - top], [44, 44]);
  const [name, does] = [await sides(title), await sides(work)];
  assert.deepEqual([name.left >= back.right, name.bottom <= does.top, does.bottom <= views.top], [true, true, true], 'its name, then what it does, then the views');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 360);
});

test('should give the field the rows of its text in a browser that gives it none, also when it comes back in sight', async (t) => {
  const { page, conversation } = await opened(t, weeklyReport(), async (ready) => {
    await ready.addInitScript(() => {
      const { supports } = CSS;
      CSS.supports = (...asked: string[]) => asked[0] !== 'field-sizing' && supports.apply(CSS, asked as [string]);
    });
    const sheet = readFileSync(new URL('../../src/ui/chat/code.css', import.meta.url), 'utf8').replace('field-sizing: content;', '');
    await ready.route(url => url.pathname === '/assets/chat-code.css', (route) => route.fulfill({ contentType: 'text/css', body: sheet }));
    await ready.reload();
  });
  const field = conversation.locator('textarea');
  assert.equal(await field.evaluate(node => getComputedStyle(node).getPropertyValue('field-sizing')), 'fixed', 'the browser uses the fallback sheet');
  const height = () => field.evaluate((node) => new Promise((done) => {
    requestAnimationFrame(() => requestAnimationFrame(() => done(node.getBoundingClientRect().height)));
  }));
  const heights = [];
  for (const text of ['', 'one\ntwo\nthree', 'a line\n'.repeat(9), 'one']) { await field.fill(text); heights.push(await height()); }
  assert.deepEqual(heights, [44, 92, 140, 44], 'one row, three, five at most, then one');
  const view = (key: MessageKey) => page.getByRole('button', { name: fr(key), exact: true }).tap();
  await view('pane.terminal');
  await field.evaluate((node: HTMLTextAreaElement) => { node.value = 'one\ntwo'; node.dispatchEvent(new Event('input')); });
  await view('pane.conversation');
  assert.equal(await height(), 68, 'a text that came while the terminal was on screen');
});

/** The list on a phone of 360 px. */
async function listed(t: TestContext, rows: Record<string, { readonly name: string; readonly [field: string]: unknown }>) {
  const { live, page } = await liveBrowser(t, {}, 'fr-CA', 'light', { ...PHONE, viewport: { width: 360, height: 800 } });
  await relay(page, rows);
  const desk = await workstation(t, live, Object.keys(rows).sort(), 'state.active', { workspaceId: 'ws-live' });
  const row = (sid: string) => page.getByRole('button', { name: rows[sid].name, exact: true });
  await row(Object.keys(rows)[0]).waitFor();
  return { page, desk, row };
}

const now = Date.now();
const DAY = 86_400_000;
const windows = [{ kind: 'five_hour', used: 42.5, reset: now }, { kind: 'seven_day', used: 57, reset: now }];
/** A session that speaks to its provider by itself, with all that its workstation can say of it. */
const session = (named: string, activity: string, more: object = {}) => ({
  name: named,
  summary: {
    activity, model: 'claude-opus-5-6', contextUsed: 38, quota: windows, seat: 47, messages: 2, gateway: 'off', jobs: { open: 3, attention: 2 },
    lastProgressAt: now, lastLine: 'Le total compte maintenant les sept jours, et le graphique le montre.', ...more,
  },
});
/** Behind a gateway: neither quota nor seat, and another model can answer. */
const routed = { quota: undefined, seat: undefined, gateway: 'idle', served: 'gpt-5.4' };
/** One session for each sign. */
const sessions = {
  waiting: session('Publier la version', 'waiting_human', { lastLine: 'Quelle version faut-il publier : celle de jeudi ou celle de ce matin ?' }),
  stuck: session('Relire le contrat', 'stuck', { ...routed, gateway: 'rate-limited' }),
  stalled: session('Mettre à jour les exemples', 'stalled', routed),
  // The longest texts that a row can hold.
  working: session('Rapport hebdomadaire des ventes de la région, avec le graphique des sept jours', 'working', {
    model: 'a-provider/' + 'm'.repeat(53), quota: ['five_hour', 'seven_day', 'spend_limit'].map((kind) => ({ kind, used: 100, reset: now + 3 * DAY })),
    seat: Number.MAX_SAFE_INTEGER, gateway: 'rate-limited', messages: 4096, jobs: { open: Number.MAX_SAFE_INTEGER, attention: Number.MAX_SAFE_INTEGER },
  }),
  background: session('Tests de nuit', 'waiting_background'),
  suspended: session('Veille des dépendances', 'idle', { loop: 'suspended', lastProgressAt: now - 3 * DAY }),
  armed: session('Relève du matin', 'idle', { loop: 'armed', messages: 0, jobs: { open: 0, attention: 0 } }),
  idle: { name: 'Nouvelle session', summary: { activity: 'idle', loop: 'none' } },
  unknown: { name: 'Session d’un ancien poste', workStatus: 'unknown' },
  finished: { ...session('Corriger le total', 'finished'), operable: false, workStatus: 'done' },
};

/** What a screen reader says of a row after its name. */
async function described(page: Page) {
  const { nodes } = await (await page.context().newCDPSession(page)).send('Accessibility.getFullAXTree');
  return (sid: keyof typeof sessions) =>
    String(nodes.find(({ role, name }) => role?.value === 'button' && name?.value === sessions[sid].name)!.description?.value).replaceAll('\u00a0', ' ');
}
const heightOf = async (part: Locator) => { const { y, height } = (await part.boundingBox())!; return { height, end: y + height }; };

test('should show whole what each session does, its means and what waits around it, on a phone of 360 px and in a narrow column', async (t) => {
  const { page, row } = await listed(t, sessions);
  const column = page.locator('aside');
  const card = page.getByText(fr('empty.open'), { exact: true });
  assert.ok((await heightOf(column)).height > 800 / 2 && await inSight(card), 'the list has the place that the card under it leaves');
  for (const sid of ['waiting', 'idle', 'working']) {
    await row(sid).scrollIntoViewIfNeeded();
    await page.screenshot({ path: `/shots/phone-status-${sid}.png`, animations: 'disabled' });
  }
  const said = await described(page);
  for (const sid of Object.keys(sessions) as (keyof typeof sessions)[]) assert.ok(said(sid).startsWith(fr(`work.${sid}`)), `${sid}: ${said(sid)}`);
  const hour = await row('waiting').locator('.st-chatSessionList__time').evaluate((node) => node.lastChild!.textContent);
  const last = (sid: 'waiting' | 'stalled' | 'armed' | 'finished') => `${sessions[sid].summary.lastLine} dernier progrès ${hour}`;
  const means = 'contexte : reste 62 % quota : reste 57 % (5 h), 43 % (7 j) siège 47 passerelle : aucune';
  const work = 'messages en attente : 2 travaux ouverts : 3, à voir : 2';
  assert.equal(said('waiting'), `attend ta réponse Claude Opus 5.6 ${means} ${work} ${last('waiting')}`);
  assert.equal(said('stalled'), `sans progrès récent Claude Opus 5.6 servi par GPT-5.4 contexte : reste 62 % passerelle : au repos ${work} ${last('stalled')}`);
  assert.equal(said('armed'), `au repos, boucle armée Claude Opus 5.6 ${means} messages : 0 travaux : 0 ${last('armed')}`, 'none is said');
  assert.equal(said('finished'), `terminé Claude Opus 5.6 ${last('finished')}`, 'nothing more is left of it');
  assert.equal(said('idle'), 'au repos Claude', 'nothing stands in for what is unknown');

  const legend = page.locator('.st-chatSessionList__legend');
  for (const width of [360, 768]) {
    await page.setViewportSize({ width, height: 900 });
    const drawn = await page.locator('aside li > button').evaluateAll((items) => items.map((item) => {
      const edge = item.getBoundingClientRect();
      const parts = [...item.querySelectorAll<HTMLElement>('span:not(.st-visually-hidden)')].filter((node) => node.checkVisibility()).map((node) => ({ node, box: node.getBoundingClientRect() }));
      const whole = '.st-chatSessionList__served, .st-chatSessionList__fact, .st-chatSessionList__time';
      return {
        name: item.getAttribute('aria-label')!, height: edge.height, sign: parts[0].box.left - edge.left,
        out: parts.filter(({ box }) => box.left < edge.left || box.right > edge.right || box.bottom > edge.bottom).map(({ node }) => node.className),
        cut: parts.filter(({ node }) => node.matches(whole) && node.scrollWidth > node.clientWidth + 1).map(({ node }) => node.textContent),
      };
    }));
    t.diagnostic(`${width} px: ${drawn.map(({ name, height }) => `${name.slice(0, 12)} ${Math.round(height)}`).join(', ')}`);
    for (const { name, height, sign, out, cut } of drawn) assert.deepEqual({ out, cut, high: height >= 44, sign }, { out: [], cut: [], high: true, sign: drawn[0].sign }, name);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    assert.ok((await heightOf(column)).end - (await heightOf(column.locator('st-chat-session-list'))).end <= 1, 'the list has the whole height of its column');
    await legend.scrollIntoViewIfNeeded();
    assert.equal(await inSight(legend), true, 'what these figures are is said under the last row');
    await page.screenshot({ path: `/shots/phone-status-${width}.png`, animations: 'disabled' });
  }
  assert.equal(await legend.innerText(), (['sessions.sampled', 'sessions.overlap', 'sessions.seats'] as const).map(fr).join(' '));
});

test('should move for a session at work alone, tell red without its colour, and open no session that is finished', async (t) => {
  const { page, desk, row } = await listed(t, sessions);
  const ring = (sid: string) => row(sid).locator('.st-statusDot__dot').evaluate((node) => getComputedStyle(node).outlineStyle);
  assert.deepEqual([await ring('waiting'), await ring('stuck'), await ring('stalled')], ['solid', 'solid', 'none']);
  const moving = () => page.locator('aside').evaluate((list) => list.getAnimations({ subtree: true })
    .map(({ effect }) => (effect as KeyframeEffect).target!.closest('button')!.getAttribute('aria-label')));
  assert.deepEqual(await moving(), [sessions.working.name]);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  assert.deepEqual(await moving(), [], 'a person who asks for less motion sees the sign at rest');
  await row('finished').tap({ force: true });
  await row('working').tap();
  assert.equal((await desk.next('term.open')).sid, 'working');
  const bar = page.locator('[slot=header-actions]');
  await page.screenshot({ path: '/shots/phone-long-name.png', animations: 'disabled' });
  assert.ok((await heightOf(bar.locator('strong'))).height < 30, 'the longest name keeps to its line');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 360);
  await bar.getByRole('button', { name: fr('sessions.back'), exact: true }).tap();
  const column = page.locator('aside');
  await column.waitFor();
  assert.ok((await heightOf(column)).end - (await heightOf(column.locator('st-chat-session-list'))).end <= 1, 'the list that comes back over a session has the whole height too');
});

/** A session on the phone whose workstation tells no conversation. */
async function unspoken(t: TestContext, ready?: (page: Page) => Promise<void>) {
  const session = await opened(t, undefined, ready);
  const { live, page, desk, conversation } = session;
  await desk.next('x-sx-watch');
  desk.output('Welcome to Claude Code');
  await page.locator('#terminal-output').getByText('Welcome to Claude Code').waitFor();
  // The site waits this long for the workstation to tell a conversation.
  await live.pass(2_000);
  await page.getByRole('button', { name: fr('pane.conversation'), exact: true }).tap();
  await conversation.getByText(fr('chat.feed.unavailable'), { exact: true }).waitFor({ timeout: 5_000 });
  return session;
}

test('should not ask to check the share of a session that has no message yet', async (t) => {
  const { page, desk, conversation } = await unspoken(t);
  await page.screenshot({ path: '/shots/phone-no-message.png' });
  assert.doesNotMatch(await page.locator('body').innerText(), /[Vv]érifie/);
  const asked: string[] = [];
  page.on('request', (request) => { if (request.url().includes('/history')) asked.push(request.url()); });
  const [question, ...answer] = weeklyReport();
  desk.share([question]);
  await conversation.getByText('Fix the weekly total and show me the chart.').waitFor({ timeout: 5_000 });
  await page.waitForTimeout(REST_MS + 500);
  assert.deepEqual(asked, [], 'the page knows that nothing came before, and asks nobody');
  desk.goOn(answer);
  await conversation.getByText('All three checks passed.').waitFor({ timeout: 5_000 });
  await page.screenshot({ path: '/shots/phone-first-message.png' });
  assert.doesNotMatch(await conversation.innerText(), /avant celui-ci|précédents/, 'nothing came before its first question');
});

test('should say that what came before cannot be read, above a long conversation that is shared late', async (t) => {
  const { page, desk, conversation } = await unspoken(t);
  // The workstation opens it with its last turn: the ones before are too long to come with it.
  desk.share(weeklyReport());
  await conversation.getByText('All three checks passed.').waitFor({ timeout: 5_000 });
  await conversation.getByText(fr('chat.olderNone'), { exact: true }).waitFor({ timeout: 5_000 });
  await page.screenshot({ path: '/shots/phone-shared-late.png' });
});

/** Where a finger comes down, as long as it stays there. */
const middle = async (part: Locator) => { const { x, y, width, height } = (await part.boundingBox())!; return { x: x + width / 2, y: y + height / 2 }; };
const command = (words: string) => ({ toolName: 'Bash', target: JSON.stringify({ command: words }), detail: 'Bash' });
/** A card takes no press for its first 0.7 s: a person reads it before. */
const READ_MS = 1_000;

/**
 * A request on a short phone whose site takes an answer. The workstation and the site of these tests take none yet: here the first
 * one says that it does, each request has a handle, and what the page sends is kept in `sent`.
 */
async function answering(t: TestContext, ask = command('make chart DAY=a'), title = ASKS, example?: { title: string; prompt: string; reply: string }) {
  const events = saveReport(ask, example);
  const sent: { readonly approvalId: string; readonly argsDigest: string; readonly decision: string }[] = [];
  let reply = { status: 202, disposition: 'pending' };
  const session = await opened(t, events, async (page) => {
    await short(page);
    await page.route('**/answers', async (route) => {
      const { approvalId } = sent[sent.push(route.request().postDataJSON()) - 1];
      await route.fulfill({ status: reply.status, json: { approvalId, disposition: reply.disposition } });
    });
    // The page keeps the fetch that it finds as it opens.
    await page.addInitScript(() => {
      const { fetch } = window;
      const takes = { completePermissionContext: 'installed-qualified', permissionResponse: 'installed-qualified' };
      const handled = ({ data, ...row }: any) => ({ ...row, data: data?.state === 'capabilities' ? { ...data, ...takes }
        : data?.reason === 'choices-unavailable' ? { ...data, reason: undefined, approvalId: String(data.displayId).padEnd(32, '_'), argsDigest: 'a'.repeat(64) } : data });
      window.fetch = async (...asked) => {
        const response = await fetch(...asked);
        const path = new URL(String(asked[0]), location.href).pathname;
        if (response.ok && path.endsWith('/bootstrap')) { const body = await response.json(); return Response.json({ ...body, events: body.events.map(handled) }); }
        if (!response.ok || !path.endsWith('/stream')) return response;
        let kept = '';
        const lines = new TransformStream<string, string>({ transform(text, out) {
          const all = (kept + text).split('\n');
          kept = all.pop()!;
          for (const line of all) out.enqueue((line.startsWith('data: ') ? 'data: ' + JSON.stringify(handled(JSON.parse(line.slice(6)))) : line) + '\n');
        } });
        return new Response(response.body!.pipeThrough(new TextDecoderStream()).pipeThrough(lines).pipeThrough(new TextEncoderStream()), response);
      };
    });
    await page.reload();
    await page.evaluate(() => {
      // How long after the last card a finger came, by the clock of the page.
      let came = 0;
      new MutationObserver((changes) => {
        if (changes.some(({ addedNodes }) => [...addedNodes].some((node) => (node as Element).classList?.contains('st-chatPermission')))) came = performance.now();
      }).observe(document.body, { childList: true, subtree: true });
      addEventListener('pointerdown', ({ timeStamp }) => { document.body.dataset.late = String(timeStamp - came); }, true);
    });
  }, example?.title);
  const { page, desk, conversation, confirmPasskey } = session;
  const request = conversation.getByRole('group', { name: title, exact: true });
  const yes = request.getByRole('button', { name: fr('chat.answer.once'), exact: true });
  const bar = page.locator('[slot=header-actions]');
  const above = (key: MessageKey) => bar.getByRole('button', { name: fr(key), exact: true });
  const granted = () => bar.getByText(fr('control.granted')).waitFor({ timeout: 5_000 });
  /** Control comes from this tap, once the passkey is confirmed. */
  const control = async (part: Locator) => {
    const popup = page.waitForEvent('popup', { timeout: 5_000 });
    await part.tap({ timeout: 5_000 });
    const passkey = await popup;
    return () => confirmPasskey(passkey);
  };
  let [last, at] = ['save', events.length];
  const over = () => ({ type: 'status', streamId: 'report', sequence: ++at, data: { state: 'approval_resolved', displayId: last, outcome: 'cancelled' } }) as ChatEvent;
  await request.waitFor({ timeout: 5_000 });
  await page.waitForTimeout(READ_MS);
  return {
    ...session, request, yes, sent, control, granted,
    answers(next: typeof reply) { reply = next; },
    /** It was answered on the workstation. */
    end() { desk.goOn([over()]); },
    /** Another request comes at once in its place, and is on screen. */
    async next(name: string, more: object = {}) {
      const before = over();
      last = name;
      desk.goOn([before, { ...events.at(-1)!, sequence: ++at, data: { ...events.at(-1)!.data, ...command('make chart DAY=' + name), displayId: name, toolCallId: name, ...more } } as ChatEvent]);
      await request.getByText('make chart DAY=' + name, { exact: true }).waitFor({ timeout: 5_000 });
    },
    /** Control without an answer: a phone gives it above the terminal. The card is then new under the finger again. `again`: the passkey is known. */
    async take(again = false) {
      await above('pane.terminal').tap();
      if (again) await above('control.take').tap({ timeout: 5_000 });
      else await (await control(above('control.take')))();
      await granted();
      await above('pane.conversation').tap();
      await page.waitForTimeout(READ_MS);
    },
    late: () => page.evaluate(() => Number(document.body.dataset.late)),
  };
}

test('should take control and send one answer for a double tap, and keep its line once the request is over', async (t) => {
  const { page, conversation, request, yes, sent, end, answers, confirmPasskey } = await answering(t);
  await page.screenshot({ path: '/shots/phone-answer.png', animations: 'disabled' });
  assert.equal(await inSight(request), true, 'from its title to its last button');
  answers({ status: 200, disposition: 'applied' });
  const popup = page.waitForEvent('popup', { timeout: 5_000 });
  const { x, y } = await middle(yes);
  await page.touchscreen.tap(x, y);
  await page.touchscreen.tap(x, y);
  await confirmPasskey(await popup);
  const said = conversation.getByText(fr('chat.answer.applied').replace('{agent}', 'Claude'), { exact: true });
  await said.waitFor({ timeout: 5_000 });
  await page.screenshot({ path: '/shots/phone-answer-applied.png', animations: 'disabled' });
  const locked = await middle(conversation.getByText('Ta réponse : Oui, cette fois', { exact: true }));
  await page.touchscreen.tap(locked.x, locked.y);
  assert.deepEqual(sent.map(({ approvalId, decision }) => [approvalId, decision]), [['save'.padEnd(32, '_'), 'allow-once']]);
  end();
  await request.waitFor({ state: 'detached', timeout: 5_000 });
  await page.screenshot({ path: '/shots/phone-answer-over.png', animations: 'disabled' });
  assert.equal(await inSight(said), true, 'the line stays when the card goes');
});

test('should send nothing when B replaces A under the finger: pressed at 260 ms, released at 900 ms', async (t) => {
  const { page, context, yes, sent, next, take, late } = await answering(t);
  await take();
  const finger = await context.newCDPSession(page);
  const { x, y } = await middle(yes);
  const down = () => finger.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
  const up = () => finger.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await down();
  await next('b');
  await page.waitForTimeout(900);
  await up();
  assert.deepEqual(sent, [], 'a finger that began on A');
  await next('c');
  await page.waitForTimeout(200);
  await down();
  assert.ok(await late() < 700, 'the machine was too slow for this test');
  await page.waitForTimeout(640);
  await up();
  assert.deepEqual(sent, [], 'a finger that began too early');
  await next('d');
  await page.waitForTimeout(200);
  await page.touchscreen.tap(x, y);
  assert.ok(await late() < 700, 'the machine was too slow for this test');
  await page.waitForTimeout(READ_MS);
  assert.deepEqual(sent, [], 'a tap that comes too early');
  await page.touchscreen.tap(x, y);
  await page.getByText(fr('chat.answer.pending'), { exact: true }).waitFor({ timeout: 5_000 });
  assert.deepEqual(sent.map(({ approvalId }) => approvalId), ['d'.padEnd(32, '_')], 'at the same place, a moment later');
});

for (const step of ['the passkey', 'control']) test(`should send nothing when B replaces A during ${step}`, async (t) => {
  const { page, desk, conversation, request, yes, sent, next, control, granted } = await answering(t);
  desk.says.control = 'later';
  const confirm = await control(yes);
  await request.getByText(fr('chat.answer.asking'), { exact: true }).waitFor({ timeout: 5_000 });
  await page.screenshot({ path: '/shots/phone-answer-asking.png', animations: 'disabled' });
  if (step === 'the passkey') await next('b');
  await confirm();
  await desk.next('term.ctl');
  if (step === 'control') await next('b');
  desk.grant();
  await granted();
  await page.waitForTimeout(READ_MS);
  await page.screenshot({ path: '/shots/phone-answer-replaced.png', animations: 'disabled' });
  assert.equal(await conversation.getByText(fr('chat.answer.unsent'), { exact: true }).count(), 0, 'no send was attempted for the card that left');
  assert.deepEqual(sent, []);
  await yes.tap();
  await conversation.getByText(fr('chat.answer.pending'), { exact: true }).waitFor({ timeout: 5_000 });
  assert.deepEqual(sent.map(({ approvalId }) => approvalId), ['b'.padEnd(32, '_')]);
});

test('should send nothing later when control is refused', async (t) => {
  const { page, desk, request, yes, sent, conversation, control, granted } = await answering(t);
  desk.says.control = 'refused-held';
  await (await control(yes))();
  await conversation.getByRole('button', { name: fr('control.take'), exact: true }).waitFor({ timeout: 5_000 });
  assert.equal(await conversation.getByText(fr('chat.answer.unsent'), { exact: true }).count(), 0, 'control was refused before any send');
  await page.screenshot({ path: '/shots/phone-answer-refused.png', animations: 'disabled' });
  desk.says.control = 'granted';
  await conversation.getByRole('button', { name: fr('control.take'), exact: true }).tap({ timeout: 2000 });
  await granted();
  await page.waitForTimeout(READ_MS);
  assert.deepEqual(sent, []);
  await yes.tap();
  await request.getByText(fr('chat.answer.pending'), { exact: true }).waitFor({ timeout: 5_000 });
  assert.equal(sent.length, 1, 'another tap is needed');
});

test('should send nothing when the key typed first: the card goes', async (t) => {
  const { page, conversation, request, yes, sent, end, control, granted } = await answering(t);
  const confirm = await control(yes);
  end();
  await request.waitFor({ state: 'detached', timeout: 5_000 });
  await confirm();
  await granted();
  await page.waitForTimeout(READ_MS);
  assert.deepEqual(sent, []);
  assert.equal(await conversation.getByText(fr('chat.answer.unsent'), { exact: true }).count(), 0, 'no send was attempted for the card that went');
});

test('should say that a long request goes on, next to its answer, until its end was seen', async (t) => {
  const { page, request, yes } = await answering(t, command('make chart DAY=1 && '.repeat(200) + 'echo LAST'));
  const more = request.getByText(fr('chat.answer.more'), { exact: true });
  const frame = request.getByRole('group', { name: 'Bash', exact: true }).first();
  await more.waitFor({ timeout: 5_000 });
  await page.screenshot({ path: '/shots/phone-answer-long.png', animations: 'disabled' });
  assert.deepEqual([await inSight(request), await yes.getAttribute('aria-disabled')], [true, null]);
  const place = await yes.boundingBox();
  const { x, y, width, height } = (await frame.boundingBox())!;
  for (let pull = 0; pull < 30 && await more.isVisible(); pull++) await swipe(page, { x: x + width / 2, y: y + height - 10 }, { y: 20 - height });
  await page.screenshot({ path: '/shots/phone-answer-long-end.png', animations: 'disabled' });
  assert.equal(await more.isVisible(), false);
  assert.ok(await frame.evaluate((node) => node.scrollHeight - node.clientHeight - node.scrollTop) < 24, 'only its end takes the words away');
  assert.deepEqual(await yes.boundingBox(), place, 'and no button moves');
});

test('should answer a question with one tap on an option, as the place that it has in the list', async (t) => {
  const options = [
    { label: 'PostgreSQL (Recommended)', description: 'The one of the site: the tests take two minutes more.' }, { label: 'SQLite', description: 'Nothing to install.' }, { label: 'None', description: '' },
  ];
  const target = JSON.stringify({ questions: [{ question: 'Which base do the tests use?', header: 'Base', multiSelect: false, options }] });
  const { page, request, sent, control } = await answering(t, { toolName: 'AskUserQuestion', target, detail: 'Which base do the tests use?' }, 'Claude te pose une question');
  await page.screenshot({ path: '/shots/phone-answer-question.png', animations: 'disabled' });
  assert.equal(await inSight(request), true);
  await (await control(request.getByRole('button', { name: 'SQLite', exact: true })))();
  await request.getByText(fr('chat.answer.pending'), { exact: true }).waitFor({ timeout: 5_000 });
  await page.screenshot({ path: '/shots/phone-answer-question-sent.png', animations: 'disabled' });
  assert.deepEqual(sent.map(({ approvalId, argsDigest, ...answer }) => answer), [{ decision: 'allow-once', answers: [{ options: [1] }] }]);
});

test('should draw a sign that no one sees apart from the same letters typed in the command', async (t) => {
  const { page, request } = await answering(t, command('rm -r "week 50\u00a0" # not "week 50\\u00a0"\r\nls\u3164-a \u202e# olleh'));
  const signs = request.getByRole('img');
  assert.deepEqual(await signs.evaluateAll((all) => all.map((sign) => sign.textContent + ' = ' + sign.getAttribute('aria-label'))),
    ['\\u00a0 = caractère invisible U+00A0', '\\r = caractère invisible U+000D', '\\u3164 = caractère invisible U+3164', '\\u202e = caractère invisible U+202E']);
  await page.screenshot({ path: '/shots/phone-answer-signs.png', animations: 'disabled' });
  assert.equal(await inSight(signs.first()), true);
  assert.equal(await signs.first().evaluate((sign) => getComputedStyle(sign).borderInlineStartStyle), 'solid', 'a frame, which no letter has');
});

test('screen 19 keeps both decisions visible across sizes, themes and languages', async (t) => {
  const example = { title: 'Rapport des ventes', prompt: 'Range le graphique dans le dossier des rapports.',
    reply: 'Le graphique est prêt. J’ai besoin de ton accord pour lancer la commande.' };
  const target = JSON.stringify({ command: 'cp semaine.svg rapports/', description: 'Copie le graphique dans les rapports' });
  const { page, conversation } = await answering(t, { toolName: 'Bash', target, detail: 'Copie le graphique dans les rapports' }, ASKS, example);
  const colors = new Set<string>();
  for (const locale of ['fr', 'en'] as const) {
    if (locale === 'en') {
      await page.locator('.st-appChrome__localeWrap > button').tap();
      await page.locator('#language-choices [lang=en]').tap();
    }
    const card = conversation.locator('.st-chatPermission');
    const choices = card.locator('.st-chatPermission__actions button');
    const names = [messages['chat.answer.once'][locale], messages['chat.answer.no'][locale]];
    await card.getByRole('button', { name: names[0] }).waitFor({ timeout: 5_000 });
    assert.deepEqual(await choices.allTextContents(), names);
    assert.equal(await conversation.getByRole('textbox').count(), 0);
    assert.equal(await card.getByRole('status').count(), 1);
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme });
      await page.waitForFunction(mode => document.documentElement.dataset.colorMode === mode, colorScheme);
      colors.add(await page.evaluate(() => getComputedStyle(document.body).backgroundColor));
      for (const [width, height] of [[360, 640], [360, 800], [412, 900], [768, 900], [1440, 900]]) {
        await page.setViewportSize({ width, height });
        await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        await page.screenshot({ path: `/shots/answers-${locale}-${width}x${height}-${colorScheme}.png`, animations: 'disabled' });
        assert.equal(await inSight(card), true, [locale, colorScheme, width, height].join(' '));
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
        const [left, right] = await choices.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().toJSON()));
        assert.deepEqual([left.height, right.height, right.x - left.right, left.width], [48, 48, 8, right.width]);
        if (width === 360) assert.deepEqual([left.x, right.right], [12, 348]);
      }
    }
  }
  assert.equal(colors.size, 2);
  await page.setViewportSize({ width: 360, height: 640 });
  const css = readFileSync(new URL('../../src/ui/chat/code.css', import.meta.url), 'utf8');
  await page.route(url => url.pathname === '/assets/chat-code.css', route =>
    route.fulfill({ contentType: 'text/css', body: css + '\nhtml { font-size: 150% }' }));
  await page.reload();
  await page.getByRole('button', { name: example.title, exact: true }).tap();
  await conversation.locator('.st-chatPermission__actions').waitFor({ timeout: 5_000 });
  await page.screenshot({ path: '/shots/answers-large.png', animations: 'disabled' });
  assert.equal(await conversation.locator('.st-chatPermission').evaluate(node => node.scrollWidth <= node.clientWidth), true);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 360);
});

test('screen 19 exposes a keyboard refusal and its receipt in the accessibility tree', async (t) => {
  const { page, conversation, request, take, sent, answers, end } = await answering(t);
  await take();
  const no = request.getByRole('button', { name: 'Non', exact: true });
  await no.focus();
  answers({ status: 200, disposition: 'applied' });
  await page.keyboard.press('Enter');
  const status = conversation.getByRole('status').filter({ hasText: 'Réponse remise à Claude.' });
  await status.waitFor({ timeout: 5_000 });
  assert.deepEqual(sent.map(({ decision }) => decision), ['deny']);
  assert.equal(await status.evaluate(node => document.activeElement === node), true);
  const tree = await conversation.locator('.st-chatPermission').ariaSnapshot();
  assert.match(tree, /Ta réponse : Non/);
  assert.doesNotMatch(tree, /button|demande ton accord/);
  assert.equal(tree.split('Réponse remise à Claude.').length, 2);
  assert.doesNotMatch(tree, /Autres choix|[a-f0-9]{64}/);
  end();
  await no.waitFor({ state: 'detached', timeout: 5_000 });
  assert.equal(await status.evaluate(node => document.activeElement === node), true);
});

test('screen 19 shows each answer state at 360 × 640', async (t) => {
  const example = { title: 'Rapport des ventes', prompt: 'Range le graphique dans le dossier des rapports.',
    reply: 'Le graphique est prêt. J’ai besoin de ton accord pour lancer la commande.' };
  const target = JSON.stringify({ command: 'cp semaine.svg rapports/', description: 'Copie le graphique dans les rapports' });
  async function phone(t: TestContext) {
    const session = await answering(t, { toolName: 'Bash', target, detail: 'Bash' }, ASKS, example);
    const { page, conversation } = session;
    await page.setViewportSize({ width: 360, height: 640 });
    async function language(locale: string) {
      await page.locator('.st-appChrome__localeWrap > button').tap();
      await page.locator('#language-choices [lang=' + locale + ']').tap();
      await page.waitForFunction(lang => document.documentElement.lang === lang, locale);
    }
    async function capture(state: string, key?: MessageKey) {
      for (const [locale, colorScheme] of [['fr', 'light'], ['fr', 'dark'], ['en', 'light']] as const) {
        if (locale === 'en') await language(locale);
        await page.emulateMedia({ colorScheme });
        await page.waitForFunction(mode => document.documentElement.dataset.colorMode === mode, colorScheme);
        const text = key ? conversation.getByText(messages[key][locale].replace('{agent}', 'Claude'), { exact: true })
          : conversation.getByRole('textbox');
        await text.waitFor({ timeout: 5_000 });
        await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        assert.ok(await inSight(text), state);
        if (!key) assert.equal(await conversation.locator('.st-chatPermission').count(), 0);
        if (state === 'handed' || state === 'unknown') {
          const card = conversation.locator('.st-chatPermission');
          const fact = locale === 'fr' ? 'Ta réponse : Oui, cette fois' : 'Your answer: Yes, this time';
          assert.equal(await card.getByRole('button').count(), state === 'unknown' ? 1 : 0);
          assert.equal(await card.getByText(messages['chat.ask.permission'][locale].replace('{agent}', 'Claude')).count(), 0);
          const reply = await conversation.getByText(example.reply, { exact: true }).boundingBox();
          const said = await card.getByText(fact, { exact: true }).boundingBox();
          const gap = reply && said && said.y - (reply.y + reply.height);
          assert.ok(gap !== null && gap >= 0 && gap < 40, `the answer follows Claude’s text within 40 px (gap: ${gap})`);
          if (state === 'handed' && locale === 'fr') {
            const notice = conversation.getByText(fr('chat.olderNone'), { exact: true });
            assert.ok(await inSight(notice));
            assert.equal(await notice.evaluate(node => {
              const word = 'celui-ci';
              const nodes = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
              for (let child = nodes.nextNode(); child; child = nodes.nextNode()) {
                const start = child.textContent!.indexOf(word);
                if (start < 0) continue;
                const range = document.createRange();
                range.setStart(child, start);
                range.setEnd(child, start + word.length);
                return range.getClientRects().length;
              }
              return 0;
            }), 1, 'celui-ci is drawn on one line');
          }
        }
        if (state === 'no-control') {
          const subtitle = page.locator('[slot=header-actions]').getByText(messages['control.refused-held'][locale]);
          await subtitle.waitFor();
          assert.ok(await subtitle.evaluate(node => node.clientHeight <= parseFloat(getComputedStyle(node).lineHeight) + 1 &&
            node.getClientRects().length === 1));
          const take = conversation.getByRole('button', { name: messages['control.take'][locale], exact: true });
          await take.waitFor();
          assert.ok(await inSight(take));
          const [takeBox, cardBox] = [await take.boundingBox(), await conversation.locator('.st-chatPermission').boundingBox()];
          assert.ok(takeBox && cardBox && takeBox.y < cardBox.y, 'take control comes before the request card');
          const tabs = await page.locator('.remote-tabs').boundingBox();
          const ownerBubble = conversation.locator('.st-chatMessage--user .st-chatMessage__bubble');
          const visibleTop = await ownerBubble.evaluate(node => new Promise<number | null>(resolve => {
            const observer = new IntersectionObserver(([{ intersectionRect }]) => {
              observer.disconnect();
              resolve(intersectionRect.height > 0 ? intersectionRect.top : null);
            });
            observer.observe(node);
          }));
          assert.ok(tabs && visibleTop !== null);
          const above = takeBox.y - (tabs.y + tabs.height);
          const below = visibleTop - (takeBox.y + takeBox.height);
          const conversationGap = await conversation.evaluate(node => parseFloat(getComputedStyle(node).rowGap));
          assert.ok(above > conversationGap && Math.abs(above - below) <= 1,
            `take control has matching clearance above and below (above: ${above}, below: ${below})`);
          assert.equal(await conversation.getByText(messages['chat.answer.unsent'][locale], { exact: true }).count(), 0,
            'no send was attempted, so nothing is said of one');
          for (const key of ['chat.answer.once', 'chat.answer.no'] as const) {
            const choice = conversation.getByRole('button', { name: messages[key][locale], exact: true });
            assert.ok(await choice.isDisabled());
            const { x, y } = await middle(choice);
            await page.touchscreen.tap(x, y);
          }
        }
        if (state === 'waiting') {
          const fields = conversation.locator('.st-chatPermission .st-chatArgument');
          assert.deepEqual(await fields.allTextContents(), [(locale === 'fr' ? 'Commande' : 'Command') + 'cp semaine.svg rapports/',
            'DescriptionCopie le graphique dans les rapports']);
        }
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 360);
        await page.screenshot({ path: '/shots/' + state + '-' + locale + '-' + colorScheme + '.png', animations: 'disabled' });
      }
      await language('fr');
    }
    return { ...session, capture };
  }

  await t.test('replacement and withdrawal without a tap', async (t) => {
    const { capture, next, end, sent, request } = await phone(t);
    await capture('waiting', 'chat.answer.once');
    await next('b');
    await capture('replaced', 'chat.answer.once');
    end();
    await request.waitFor({ state: 'detached', timeout: 5_000 });
    await capture('withdrawn');
    assert.deepEqual(sent, []);
  });

  await t.test('expiry without a tap', async (t) => {
    const { next, request, sent, capture } = await phone(t);
    await next('b', { expiresAt: Date.now() + 1500 });
    await request.waitFor({ state: 'detached', timeout: 5_000 });
    await capture('expired');
    assert.deepEqual(sent, []);
  });

  await t.test('control held elsewhere', async (t) => {
    const { capture, desk, yes, control, sent } = await phone(t);
    desk.says.control = 'refused-held';
    await (await control(yes))();
    await capture('no-control', 'chat.answer.once');
    assert.deepEqual(sent, []);
  });

  for (const disposition of ['applied', 'uncertain']) await t.test(disposition, async (t) => {
    const { page, capture, yes, control, answers, sent } = await phone(t);
    answers({ status: 200, disposition });
    const hold = Promise.withResolvers<void>();
    await page.route('**/answers', async route => { await hold.promise; await route.fallback(); });
    await (await control(yes))();
    try {
      if (disposition === 'applied') await capture('sending', 'chat.answer.sending');
    } finally { hold.resolve(); }
    if (disposition === 'applied') await capture('handed', 'chat.answer.applied');
    else await capture('unknown', 'chat.answer.uncertain');
    assert.deepEqual(sent.map(({ decision }) => decision), ['allow-once']);
  });
});

test('plain conversation at 360 × 640', async t => {
  const events = saveReport({}, { prompt: 'Range le graphique dans le dossier des rapports.', reply: 'Le graphique est prêt.' });
  const { page, conversation } = await opened(t, events.slice(0, -1),
    page => page.setViewportSize({ width: 360, height: 640 }), 'Rapport des ventes', 'idle');
  await conversation.getByRole('textbox').waitFor();
  await conversation.getByText('Le graphique est prêt.').waitFor();
  assert.equal(await conversation.locator('.st-chatMessage__pulse').count(), 0, 'no typing dot stays under the text');
  assert.equal(await conversation.getByRole('textbox').isDisabled(), true, 'at rest in viewing only, the field is inactive');
  const main = conversation.locator('st-chat-composer button');
  assert.deepEqual([await main.evaluate(node => node.dataset.icon), await main.isDisabled()], ['send', true], 'an arrow, never a square, when idle');
  for (const [lang, colorScheme] of [['fr', 'light'], ['fr', 'dark'], ['en', 'light']] as const) {
    if (lang === 'en') {
      await page.locator('.st-appChrome__localeWrap > button').tap();
      await page.locator('#language-choices [lang=en]').tap();
    }
    await page.emulateMedia({ colorScheme });
    await page.waitForFunction(mode => document.documentElement.dataset.colorMode === mode, colorScheme);
    await page.screenshot({ path: '/shots/plain-' + lang + '-' + colorScheme + '.png', animations: 'disabled' });
  }
  const bar = page.locator('[slot=header-actions]');
  assert.equal(await bar.count(), 1);
  assert.equal(await bar.locator('.remote-back').isVisible(), true);
  assert.equal(await bar.locator('.remote-name strong').innerText(), 'Rapport des ventes');
  assert.equal(await bar.locator('.remote-work').isVisible(), true);
  const viewing = bar.getByText('Viewing only', { exact: true });
  assert.ok((await viewing.boundingBox())!.width > 40);
  assert.equal(await bar.getByRole('button').count(), 3);
  await bar.getByRole('button', { name: 'Terminal', exact: true }).tap();
  for (const name of ['Take control', 'Close terminal', 'Conversation']) {
    assert.ok(await inSight(bar.getByRole('button', { name, exact: true })));
  }
});

test('control actions use the same verb in both languages', () => {
  assert.deepEqual([messages['control.take'], messages['terminal.takeSend'], messages['chat.takeStop']], [
    { fr: 'Prendre le contrôle', en: 'Take control' },
    { fr: 'Prendre le contrôle et envoyer', en: 'Take control and send' },
    { fr: 'Prendre le contrôle et arrêter', en: 'Take control and stop' },
  ]);
});

for (const size of [100, 150]) test('terminal send fits at 360px with text at ' + size + '%', async t => {
  const { page } = await opened(t, saveReport().slice(0, -1), async page => {
    await page.setViewportSize({ width: 360, height: 640 });
    const css = readFileSync(new URL('../../src/ui/chat/code.css', import.meta.url), 'utf8');
    await page.route(url => url.pathname === '/assets/chat-code.css', route =>
      route.fulfill({ contentType: 'text/css', body: css + '\nhtml { font-size: ' + size + '% }' }));
    await page.reload();
  });
  await page.locator('[slot=header-actions]').getByRole('button', { name: 'Terminal', exact: true }).tap();
  const send = page.locator('#terminal-panel form button');
  await send.filter({ hasText: fr('terminal.takeSend') }).waitFor({ timeout: 5000 });
  assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).fontSize), size === 150 ? '24px' : '16px');
  await send.scrollIntoViewIfNeeded();
  assert.ok(await send.evaluate(node => node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight &&
    node.getBoundingClientRect().left >= 0 && node.getBoundingClientRect().right <= innerWidth));
});
