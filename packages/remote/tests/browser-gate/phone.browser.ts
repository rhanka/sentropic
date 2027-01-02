// A real conversation read on a phone, with one finger: each test starts from what a person could not do
// on the page of a real trial. 412 px wide, on the page as it is built and served.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { Locator, Page } from 'playwright';
import type { ChatEvent } from '../../src/ui/chat/reader.ts';
import { words } from '../../src/ui/chat/words.ts';
import { messages } from '../../src/ui/i18n/messages.ts';
import type { MessageKey } from '../../src/ui/i18n/messages.ts';
import { REST_MS } from '../../src/ui/ds/chat-thread.ts';
import { PHONE, liveBrowser, swipe } from '../fixtures/live/chromium.ts';
import { workstation } from '../fixtures/live/peers.ts';
import { capabilities } from '../fixtures/ui/site.ts';
import { pageOf, saveMenuTest, tape, menuReview } from '../fixtures/ui/tape.ts';

const name = 'Menu review';
const fr = (key: MessageKey) => messages[key].fr;

/** The session of `events` opened with a tap. `ready` comes before it, once the page is there. */
async function opened(t: TestContext, events?: readonly ChatEvent[], ready: (page: Page) => Promise<unknown> = async () => {},
  shareRevision?: string, locale: 'fr' | 'en' = 'fr') {
  const browser = await liveBrowser(t, {}, locale === 'fr' ? 'fr-CA' : 'en-US', 'light', PHONE);
  const { live, page } = browser;
  await ready(page);
  const desk = await workstation(t, live, ['shell-1'], 'state.active', { workspaceId: 'ws-live', name, ...(shareRevision && { shareRevision }) }, events);
  await page.locator('button[data-session-id]:not([aria-disabled])').and(page.getByRole('button', { name: new RegExp('^' + name + ' · ') })).tap();
  const conversation = page.locator('#conversation');
  const thread = conversation.getByRole('log');
  const call = (tool: string) => conversation.locator('.st-collapsible').filter({ has: page.getByRole('button', { name: new RegExp(`^${tool} ·`) }) });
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
  assert.deepEqual(await call('Edit').locator('.removed').evaluateAll(lines => lines.map(line => line.textContent!.slice(2))), before.slice(0, 2), 'the old lines');
  assert.deepEqual(await call('Edit').locator('.added').evaluateAll(lines => lines.map(line => line.textContent!.slice(2))), after.slice(0, 2), 'the new lines');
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
  const line = (day: number) => `day ${day}: the focus test result`;
  const request = JSON.stringify({ file_path: 'data/days.txt', content: Array.from({ length: 90 }, (_, at) => line(at + 1)).join('\n') });
  const turn = tape('days');
  turn.user('Write one line for each day.');
  turn.emit('tool_call_start', { tool_call_id: 'w', name: 'Write', args: request.slice(0, request.indexOf('day 60') + 9) });
  const { open: answer, hold } = past();
  const { page, desk, conversation, thread, call, open } = await opened(t, turn.events, hold);
  await open('Write');
  const frame = thread;
  const place = async () => ({ top: await frame.evaluate((node) => node.scrollTop), line: (await frame.getByText(line(30), { exact: true }).boundingBox())!.y });
  const [{ x, y, width, height }, edge] = [(await frame.boundingBox())!, (await thread.boundingBox())!];
  const from = Math.min(y + height, edge.y + edge.height) - 20;
  await swipe(page, { x: x + width / 2, y: from }, { y: -300 });
  const before = await place();
  assert.ok(before.top > 200, 'the finger went down in the file');
  // What the page says by itself, above the conversation, comes meanwhile.
  answer();
  await conversation.getByRole('button', { name: fr('chat.older'), exact: true }).waitFor({ state: 'hidden', timeout: 5_000 });
  desk.goOn([{ type: 'tool_call_delta', streamId: 'days', sequence: turn.events.length + 1, data: { tool_call_id: 'w', delta: request.slice(request.indexOf('day 60') + 9) } }]);
  await frame.getByText(line(90), { exact: true }).waitFor({ state: 'attached', timeout: 5_000 });
  await page.screenshot({ path: '/shots/phone-being-written.png' });
  assert.deepEqual(await place(), before, 'the same line, at the same place');
  await open('Write');
  assert.equal(await frame.getByText(line(90), { exact: true }).count(), 0);
});

test('should open the line under the finger, also when it is the last one in sight', async (t) => {
  const turn = tape('files');
  turn.user('Read each file of the report.');
  for (let at = 1; at <= 40; at++) turn.tool('file-' + at, 'Read', { file_path: `data/day-${at}.csv` }, 'day,total');
  turn.done();
  const { page, conversation, thread, call } = await opened(t, turn.events);
  const line = (at: number) => conversation.getByRole('button', { name: `Read · day-${at}.csv` });
  const latest = conversation.locator('button.latest');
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
  const session = await opened(t, menuReview());
  const { page } = session;
  const answer = page.getByText('All three checks passed.');
  await answer.waitFor();
  const asked = page.waitForEvent('requestfailed', { predicate: (request) => request.url().endsWith('/auth/session'), timeout: 5_000 });
  await cut(session, async () => {
    await page.getByText(fr('chat.feed.offline')).waitFor({ timeout: 5_000 });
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
  await swipe(page, { x: x + width / 2, y: y + height / 3 }, { y: 180 });
  await conversation.locator('button.latest').waitFor({ timeout: 2_000 });
  const before = (await placeOf(page, line(45)))!;
  assert.ok(before.y > 0 && before.y < height, 'the line is on screen');
  // The workstation tells it again from the start, and the line that is read comes later than the ones before.
  const written = turn.events.length;
  const rest = desk.withhold(30);
  await cut(session, () => page.getByText(fr('chat.feed.offline')).waitFor({ timeout: 5_000 }));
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
  await swipe(page, { x: x + width / 2, y: y + height / 3 }, { y: 180 });
  await conversation.locator('button.latest').waitFor({ timeout: 2_000 });
  const before = (await placeOf(page, line(45)))!;
  assert.ok(before.y > 0 && before.y < height, 'the line is on screen');
  // Only the last lines are told again, all after the one that is read. The workstation names their turn otherwise: it has not read its question.
  for (const name of ['days', 'its-end']) {
    const from = turn.events.length - 12;
    const told = () => turn.events.slice(from).map((event, index) => ({ ...event, streamId: name, sequence: index + 1 }));
    await cut(session, async () => {
      await page.getByText(fr('chat.feed.offline')).waitFor({ timeout: 5_000 });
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

test('should keep the Markdown line in view when a newer reading fills a gap', async (t) => {
  const line = (day: number) => `Day ${day}: what changed, and its total.`;
  /** These days as one answer of the workstation, under the name that it gives to it. */
  const days = (name: string, from: number, to: number) => {
    const turn = tape(name);
    for (let day = from; day <= to; day++) turn.emit('content_delta', { delta: `- **${line(day)}**\n` });
    return turn.events;
  };
  const session = await opened(t, days('first', 1, 60));
  const { page, desk, conversation, thread } = session;
  const written = (day: number) => page.waitForFunction((words) => document.querySelector('#conversation')!.textContent!.includes(words), line(day), { timeout: 5_000 });
  const again = (events: readonly ChatEvent[]) => cut(session, async () => {
    await page.getByText(fr('chat.feed.offline')).waitFor({ timeout: 5_000 });
    desk.share(events);
  });
  await written(60);
  await again(days('end', 71, 130));
  await written(130);
  await thread.evaluate(log => log.scrollTop = log.scrollHeight);
  assert.equal(await conversation.getByText(fr('chat.gap')).count(), 1);
  const { x, y, width, height } = (await thread.boundingBox())!;
  await swipe(page, { x: x + width / 2, y: y + height / 3 }, { y: 180 });
  await conversation.locator('button.latest').waitFor({ timeout: 2_000 });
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

test('should keep typing in the same field when the conversation becomes known', async (t) => {
  const hold = past();
  const { page, desk, conversation } = await opened(t, menuReview(),
    (ready) => ready.route('**/bootstrap*', async (route) => { await hold.answered; await route.continue(); }));
  const field = conversation.getByRole('textbox');
  await field.fill('make ');
  assert.equal(await conversation.getByTestId('chat-composer-send-button').isDisabled(), true);
  hold.open();
  await conversation.getByText('All three checks passed.').waitFor();
  await page.keyboard.type('chart');
  assert.equal(await field.inputValue(), 'make chart');
  assert.equal(desk.count('term.ctl'), 0);
  assert.equal(desk.typed(), '');
});

// The site of this repository has no route for older messages: in both tests, its own 404 answers.
for (const [length, lines] of [['that fits on the screen', 1], ['that scrolls', 60]] as const) {
  test('should announce once what cannot be read above a conversation ' + length, async (t) => {
    const before = tape('before');
    before.user('List the files of the report.');
    before.words('One file for each day of the year.\n'.repeat(lines));
    before.done();
    const { open, hold } = past();
    const { page, conversation, thread } = await opened(t, [...before.events, ...tape('short').events], hold);
    await page.getByText('One file for each day of the year.').first().waitFor();
    const { x, y, width, height } = (await thread.boundingBox())!;
    const above = () => thread.evaluate((node) => node.scrollTop);
    for (let gesture = 0; gesture < 8 && await above() > 0; gesture++) await swipe(page, { x: x + width / 2, y: y + 20 }, { y: height - 60 });
    const first = page.getByText('List the files of the report.');
    // Keep room above the anchor for the loading button to disappear.
    if (lines > 1) {
      await thread.evaluate(log => log.scrollTop = 80);
      await page.waitForFunction(() => document.querySelector('[role=log]')!.scrollTop === 80);
    }
    const reading = await first.boundingBox();
    open();
    const said = conversation.getByRole('status').filter({ hasText: fr('chat.olderUnavailable') });
    await said.waitFor({ state: 'attached', timeout: 5_000 });
    await page.screenshot({ path: `/shots/phone-older-${lines}.png` });
    assert.equal(await said.evaluate((node) => node.getBoundingClientRect().height), 1);
    assert.deepEqual(await first.boundingBox(), reading, 'and no line moves when it comes');
    assert.equal(await said.count(), 1);
    assert.equal(await conversation.getByRole('button', { name: /[Mm]essages précédents/ }).count(), 0, 'no button that can only fail');
  });
}

/** The end of what Claude asks: the workstation never says how it was answered. */
const answeredThere = (events: readonly ChatEvent[]) =>
  ({ type: 'status', streamId: 'report', sequence: events.length + 1, data: { state: 'approval_resolved', displayId: 'save', outcome: 'cancelled' } }) as ChatEvent;
const ASKS = fr('chat.ask.permission').replace('{agent}', fr('chat.agent'));
/** What the bars of a browser leave of the screen of a phone. */
const short = (page: Page) => page.setViewportSize({ width: PHONE.viewport.width, height: 740 });
/** Whether it is on the screen from its top to its bottom, and not only in the page. */
const inSight = (part: Locator) => part.evaluate((node) => new Promise<boolean>((resolve) => {
  new IntersectionObserver(([{ boundingClientRect, intersectionRect }], observer) => {
    observer.disconnect();
    resolve(intersectionRect.width > 0 && intersectionRect.height > boundingClientRect.height - 1);
  }).observe(node);
}));
const cardOf = (page: Page) => page.locator('#conversation .st-chatRequest');
const sendOf = (page: Page) => page.getByRole('button', { name: fr('chat.send'), exact: true });
const sentText = (page: Page, text: string) => page.locator('#conversation [role=log] .st-chatMessage--user')
  .filter({ has: page.getByText(text, { exact: true }) });
const received = (page: Page, text: string) => sentText(page, text).getByText(fr('chat.received'), { exact: true });
const acquires = (desk: Awaited<ReturnType<typeof opened>>['desk']) =>
  desk.all('term.ctl').filter(frame => frame.action === 'acquire').length;

test('should show the read-only request until answered on the workstation, without taking control', async t => {
  const events = saveMenuTest();
  const { page, desk, conversation } = await opened(t, events, short);
  const request = cardOf(page);
  await request.waitFor();
  const body = await request.innerText();
  for (const text of [ASKS, 'Create the menu focus test?', 'tests/menu-focus.spec.ts', fr('chat.ask.terminal')]) {
    assert.ok(body.includes(text), text);
  }
  assert.equal(await request.getByRole('button').count(), 0);
  desk.goOn([answeredThere(events)]);
  await request.waitFor({ state: 'detached' });
  assert.doesNotMatch(await conversation.innerText(), /Décision|annulée|tests\/menu-focus\.spec\.ts/);
  assert.equal(await conversation.getByRole('textbox').evaluate(node => node === document.activeElement), false);
  assert.deepEqual([acquires(desk), desk.typed()], [0, '']);
});

async function aboveRequest(t: TestContext) {
  const turn = tape('before');
  turn.user('Review the report.');
  turn.words('The totals of the last seven days.\n'.repeat(60));
  turn.done();
  const events = saveMenuTest();
  const session = await opened(t, [...turn.events, ...events], short);
  const { page, thread } = session;
  await cardOf(page).waitFor();
  const { x, y, width, height } = (await thread.boundingBox())!;
  await swipe(page, { x: x + width / 2, y: y + 80 }, { y: height - 140 });
  await page.locator('button.latest').waitFor();
  assert.equal(await inSight(cardOf(page)), false);
  return { ...session, events };
}

test('should reach the request again from earlier lines', async t => {
  const { page, desk } = await aboveRequest(t);
  await page.locator('button.latest').tap();
  assert.equal(await inSight(cardOf(page)), true);
  assert.equal(await cardOf(page).getByText(fr('chat.ask.terminal')).isVisible(), true);
  assert.equal(acquires(desk), 0);
});

test('should keep the reading position when a request below it resolves', async t => {
  const { page, desk, thread, events } = await aboveRequest(t);
  await page.locator('button.older').waitFor({ state: 'hidden' });
  const top = await thread.evaluate(log => log.scrollTop);
  desk.goOn([answeredThere(events)]);
  await cardOf(page).waitFor({ state: 'detached' });
  assert.equal(await thread.evaluate(log => log.scrollTop), top);
  assert.equal(await thread.isVisible(), true);
});

async function drafted(t: TestContext) {
  const session = await opened(t, menuReview(), short);
  const { conversation, page } = session;
  await conversation.getByText('All three checks passed.').waitFor();
  const input = conversation.getByRole('textbox');
  const send = sendOf(page);
  const text = 'Then the month';
  await input.fill(text);
  await send.and(page.locator(':enabled')).waitFor();
  return { ...session, send, input, text };
}

for (const reconnect of [false, true]) test('should show one echo of a double tap' + (reconnect ? ' after reconnect' : ''), async t => {
  const session = await drafted(t);
  const { desk, page, input, text, send } = session;
  assert.equal(acquires(desk), 0);
  desk.says.control = 'later';
  const { x, y } = await middle(send);
  await page.touchscreen.tap(x, y);
  await page.touchscreen.tap(x, y);
  await desk.next('term.ctl', frame => frame.action === 'acquire');
  assert.deepEqual([acquires(desk), desk.typed(), await input.inputValue()], [1, '', text]);
  const attempt = sentText(page, text);
  await attempt.getByText(fr('chat.sending'), { exact: true }).waitFor();
  assert.equal(await received(page, text).count(), 0);
  assert.equal(await page.locator('.compose [role=status]').count(), 0);
  desk.grant();
  await received(page, text).waitFor();
  assert.deepEqual([acquires(desk), desk.typed(), await input.inputValue()], [1, text + '\r', '']);
  const echo = tape('month-delivered');
  echo.user(text);
  echo.words('I will review the month.');
  echo.done();
  if (reconnect) await cut(session, async () => {
    await page.getByText(fr('chat.feed.offline')).waitFor();
    desk.goOn(echo.events);
  }); else desk.goOn(echo.events);
  await page.getByRole('log').getByText('I will review the month.', { exact: true }).waitFor();
  assert.equal(await attempt.count(), 1);
  assert.equal(await received(page, text).count(), 1);
});

test('should keep a single paste over the sent text when its Return is acknowledged', async t => {
  const { desk, page, context, input, send, text } = await drafted(t);
  const acknowledge = desk.holdReturn();
  await send.tap();
  await desk.next('term.in', frame => frame.dataB64 === 'DQ==');
  assert.equal(await received(page, text).count(), 0);

  const replacement = text + ' and the year';
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(page.url()).origin });
  await page.evaluate(value => navigator.clipboard.writeText(value), replacement);
  await input.evaluate((field: HTMLTextAreaElement) => { field.focus(); field.select(); });
  await input.press('Control+V');
  assert.equal(await input.inputValue(), replacement);

  acknowledge();
  await received(page, text).waitFor();
  assert.equal(await input.inputValue(), replacement);
});

test('should require a workstation check after uncertain input and never replay it', async t => {
  const { desk, page, input, send, text } = await drafted(t);
  desk.says.key = 'uncertain';
  await send.tap();
  const checked = page.getByRole('button', { name: fr('control.checked') });
  await checked.waitFor();
  const attempt = sentText(page, text);
  await attempt.getByText(fr('terminal.send.uncertain'), { exact: true }).waitFor();
  await attempt.getByText(fr('control.unsure'), { exact: true }).waitFor();
  assert.equal(await received(page, text).count(), 0);
  assert.equal(await attempt.getByRole('button', { name: fr('control.checked') }).count(), 1);
  assert.equal(await send.isDisabled(), true);
  assert.equal(await input.inputValue(), text);
  const before = desk.typed();
  assert.ok(before.startsWith(text));
  desk.says.key = 'applied';
  await checked.tap();
  await send.and(page.locator(':enabled')).waitFor();
  assert.equal(desk.typed(), before);
});

const heldNotice = (page: Page) => page.locator('#conversation').getByText(
  'Une autre connexion a le contrôle. Réessaie dans un moment.', { exact: true });

test('should retain the draft on refusal and send only on a fresh tap', async t => {
  const { desk, page, input, send, text } = await drafted(t);
  desk.says.control = 'later';
  await send.tap();
  await desk.next('term.ctl', frame => frame.action === 'acquire');
  const attempt = sentText(page, text);
  await attempt.getByText(fr('chat.sending'), { exact: true }).waitFor();
  desk.replyToAcquire('refused-held');
  const refused = attempt.filter({ has: page.getByText(fr('chat.notSent'), { exact: true }) });
  await refused.waitFor();
  assert.ok(await inSight(heldNotice(page)));
  assert.equal(await input.inputValue(), text);
  await input.fill('');
  await refused.getByRole('button', { name: fr('chat.takeBackLabel'), exact: true }).tap();
  assert.deepEqual([desk.typed(), await input.inputValue()], ['', text]);
  desk.says.control = 'granted';
  await send.tap();
  await received(page, text).waitFor();
  assert.deepEqual([acquires(desk), desk.typed()], [2, text + '\r']);
  assert.equal(await refused.count(), 1);
  assert.ok(await refused.getByText(fr('control.refused-held'), { exact: true }).isVisible());
});

for (const pending of [false, true]) test('should reopen in observation after losing the link ' +
  (pending ? 'during control acquisition' : 'with an unsent draft'), async t => {
  const session = await drafted(t);
  const { desk, page, input, text, send } = session;
  if (pending) {
    desk.says.control = 'later';
    await send.tap();
    await desk.next('term.ctl', frame => frame.action === 'acquire');
  }
  const count = desk.all('term.open').length;
  await cut(session, () => page.getByText(fr('chat.feed.offline')).waitFor());
  await send.and(page.locator(':enabled')).waitFor();
  assert.equal(desk.all('term.open').length, count + 1);
  assert.deepEqual(desk.all('term.open').map(frame => frame.mode), ['observe', 'observe']);
  assert.deepEqual([acquires(desk), desk.typed(), await input.inputValue()], [Number(pending), '', text]);
  desk.says.control = 'granted';
  await send.tap();
  await received(page, text).waitFor();
  assert.deepEqual([acquires(desk), desk.typed()], [Number(pending) + 1, text + '\r']);
});

test('should say that a stop never left when control is held elsewhere', async (t) => {
  const turn = tape('go');
  turn.user('Check the menu focus.');
  turn.words('I am reading the file.');
  const { page, desk, conversation } = await opened(t, turn.events, short);
  desk.says.control = 'refused-held';
  await conversation.getByRole('button', { name: fr('chat.stop'), exact: true }).tap({ position: { x: 1, y: 43 }, timeout: 5_000 });
  const said = conversation.getByText(fr('chat.stopUnsent'));
  await said.waitFor({ timeout: 5_000 });
  assert.ok(await inSight(heldNotice(page)));
  await page.screenshot({ path: '/shots/phone-stop-unsent.png', animations: 'disabled' });
  assert.deepEqual([await inSight(said), acquires(desk), desk.typed()], [true, 1, '']);
});

for (const reply of ['granted', 'refused-held'] as const) test('should request control again after reconnect: ' + reply, async t => {
  const session = await drafted(t);
  const { desk, input, page, send, text } = session;
  await send.tap();
  await received(page, text).waitFor();
  await input.fill('After reconnect');
  await cut(session, () => page.getByText(fr('chat.feed.offline')).waitFor());
  await send.and(page.locator(':enabled')).waitFor();
  assert.equal(acquires(desk), 1);
  desk.says.control = reply;
  await send.tap();
  if (reply === 'refused-held') {
    await sentText(page, 'After reconnect').getByText(fr('chat.notSent'), { exact: true }).waitFor();
    assert.ok(await inSight(page.locator('#conversation').getByText(fr('control.refused-kept'), { exact: true })));
    assert.equal(desk.typed(), text + '\r');
    assert.equal(await input.inputValue(), 'After reconnect');
    desk.says.control = 'granted';
    await send.tap();
  }
  await received(page, 'After reconnect').waitFor();
  assert.equal(await received(page, text).count(), 1);
  assert.equal(desk.typed(), text + '\rAfter reconnect\r');
  assert.equal(acquires(desk), reply === 'granted' ? 2 : 3);
});

test('should block the draft if the workstation leaves before the grant', async t => {
  const { desk, page, input, send, text } = await drafted(t);
  desk.says.control = 'later';
  await send.tap();
  await desk.next('term.ctl', frame => frame.action === 'acquire');
  desk.drop();
  await send.and(page.locator(':disabled')).waitFor();
  assert.equal(await input.inputValue(), text);
  assert.equal(desk.typed(), '');
});

for (const kind of ['recent', 'older'] as const) test('should isolate the stop during output repair with a workstation that is ' + kind, async t => {
  const turn = tape('busy');
  turn.user('Review the log.');
  turn.words('Reading the log.');
  const { page, desk, conversation } = await opened(t, turn.events, short);
  const stop = conversation.getByRole('button', { name: fr('chat.stop'), exact: true });
  await stop.waitFor();
  const field = conversation.getByRole('textbox');
  await field.fill('Unsent draft');
  const repair = desk.repair(400, kind);
  // The workstation is already behind, but the phone has not yet heard about the gap.
  await stop.tap();
  const frame = await desk.next('term.in');
  // Chat stops with Space + Escape, never with the removed raw Ctrl-C shortcut.
  assert.deepEqual([frame.dataB64, frame.epoch], ['IBs=', 1]);
  const refusal = conversation.getByText(fr('chat.stopLate'), { exact: true });
  await refusal.waitFor();
  if (kind === 'older') {
    assert.ok(await inSight(refusal));
    assert.equal(await refusal.innerText(), 'L’arrêt n’est pas parti. Réessaie ou vérifie ton poste.');
    assert.equal(await stop.count(), 1);
    assert.equal(desk.all('term.in').length, 1, 'no delete or retry after a rejected stop');
  }
  assert.equal(desk.typed(), '');
  assert.equal(await field.inputValue(), 'Unsent draft');
  repair.tell();
  repair.screen('The last line.\r\n');
  await stop.and(page.locator(':enabled')).tap();
  await desk.next('term.in', item => item.inSeq === 3);
  assert.equal(acquires(desk), 1);
  assert.equal(desk.typed(), ' \x1b\x7f');
  assert.equal(await refusal.isVisible(), false);
  assert.equal(await field.inputValue(), 'Unsent draft');
});

test('should keep the draft when a question appears before control arrives', async t => {
  const { page, desk, send, input, text } = await drafted(t);
  desk.says.control = 'later';
  await send.tap();
  await desk.next('term.ctl', frame => frame.action === 'acquire');
  desk.goOn(saveMenuTest());
  await cardOf(page).waitFor();
  desk.grant();
  await page.getByPlaceholder(fr('chat.approval'), { exact: true }).waitFor();
  assert.deepEqual([desk.typed(), await input.inputValue(), await send.isDisabled()], ['', text, true]);
  assert.equal(await inSight(cardOf(page)), true);
});

test('should keep the draft while a resync has an unseen question', async t => {
  const session = await drafted(t);
  const { page, desk, conversation, input, text, send } = session;
  // After a cut the site tells the turn of the question first: the page waits for the turn that its screen ends with.
  const said = (...stories: (readonly ChatEvent[])[]) => ({ cursor: 'c1', events: [
    { streamId: 'view:1', eventType: 'status', sequence: 1, data: capabilities },
    ...stories.flatMap((story) => pageOf(story).map((event, at) => ({ ...event, sequence: at + 1 }))),
  ] });
  const stream = past();
  const started = past();
  await page.route('**/bootstrap*', route => route.fulfill({ json: said(saveMenuTest()) }), { times: 1 });
  await page.route('**/stream*', async (route) => {
    started.open();
    await stream.answered;
    await route.fulfill({ contentType: 'text/event-stream', body: 'event: stream_ready\ndata: {"data":{"resync":true}}\n\n' });
  }, { times: 1 });
  await cut(session, async () => {
    await page.getByText(fr('chat.feed.offline')).waitFor();
    desk.share([...menuReview(), ...saveMenuTest()]);
  });
  await started.answered;
  assert.equal(await send.isDisabled(), true);
  assert.deepEqual([desk.typed(), await input.inputValue(), acquires(desk)], ['', text, 0]);
  stream.open();
  await conversation.getByText('Add a regression test for Escape.').waitFor({ state: 'attached', timeout: 5_000 });
  await cardOf(page).waitFor();
  assert.deepEqual([desk.typed(), await input.inputValue(), await send.isDisabled()], ['', text, true]);
});

test('should keep the answer to a long request in reach, and all of its text', async (t) => {
  // As long as the workstation sends them.
  const long = (text: string) => text.repeat(150).slice(0, 2_990) + ' LAST WORD';
  const [command, detail] = [long('make chart DAY=1 && '), long('Draw one chart for each day. ')];
  const { page, conversation } = await opened(t, saveMenuTest({ toolName: 'Bash', target: command, detail }), short);
  const request = conversation.locator('.st-chatRequest').filter({ hasText: ASKS });
  await request.waitFor({ timeout: 5_000 });
  await page.screenshot({ path: '/shots/phone-request-long.png', animations: 'disabled' });
  assert.equal(await inSight(request), true, 'from its title to its button');
  const description = request.locator('.st-chatPermission__desc');
  assert.ok((await description.textContent())!.includes(detail));
  assert.equal(await description.locator('code').textContent(), command);
  for (const [part, vertical] of [[description.locator('p'), true], [description.locator('pre'), false]] as const) {
    const { x, y, width, height } = (await part.boundingBox())!;
    await swipe(page, { x: x + width - 16, y: y + height / 2 }, vertical ? { y: -height / 2 } : { x: 32 - width });
    assert.ok(await part.evaluate((node, down) => down ? node.scrollTop > 0 : node.scrollLeft > 0, vertical));
  }
  assert.equal(await inSight(request.getByText(fr('chat.ask.terminal'))), true);
});

test('should say where the rest of a plan is, next to the way there, when the workstation cuts it', async (t) => {
  // Of a plan it sends 3,000 bytes, then the name of the tool in place of a reason.
  const plan = Array.from({ length: 99 }, (_, at) => `${at + 1}. Draw the chart of day ${at + 1}.`).join('\n').slice(0, 2_850) + '…';
  const { page, conversation } = await opened(t, saveMenuTest({ toolName: 'ExitPlanMode', detail: 'ExitPlanMode', target: plan }), short);
  const request = conversation.locator('.st-chatRequest').filter({ hasText: fr('chat.ask.plan').replace('{agent}', fr('chat.agent')) });
  await request.waitFor({ timeout: 5_000 });
  await page.screenshot({ path: '/shots/phone-plan-cut.png', animations: 'disabled' });
  assert.equal(await request.getByText(fr('chat.ask.terminal')).isVisible(), true);
  assert.equal(await conversation.getByText(fr('chat.ask.cut')).isVisible(), true);
  assert.equal(await request.locator('pre code').textContent(), plan);
  assert.equal(await request.getByRole('button').count(), 0);
  assert.equal(await inSight(request), true);
});

test('should show no request while the link is cut: nobody knows whether it still waits', async (t) => {
  const events = saveMenuTest();
  const session = await opened(t, events);
  const { page, desk, conversation } = session;
  const request = conversation.locator('.st-chatRequest').filter({ hasText: ASKS });
  await request.waitFor({ timeout: 5_000 });
  await cut(session, async () => {
    await conversation.getByText(fr('chat.feed.offline')).waitFor({ timeout: 5_000 });
    assert.equal(await request.count(), 0);
    assert.doesNotMatch(await page.locator('#main-panel').innerText(), /1 en attente/);
  });
  await request.waitFor({ timeout: 5_000 });
  await cut(session, async () => { desk.goOn([answeredThere(events)]); await request.waitFor({ state: 'detached', timeout: 5_000 }); });
  await conversation.getByText(fr('chat.feed.offline')).waitFor({ state: 'hidden', timeout: 5_000 });
  await page.waitForTimeout(500);
  assert.equal(await request.count(), 0, 'it was answered meanwhile');
});

test('should offer no older messages when nothing came before', async (t) => {
  const { page, conversation } = await opened(t, menuReview(), async (ready) => {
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
  friday.user('What happens when Escape closes the menu?');
  friday.words('The menu loses keyboard focus.');
  friday.done();
  const [question, ...answer] = menuReview();
  let down = true;
  const { open, answered } = past();
  const session = await opened(t, [question], (page) => page.route('**/api/v1/chat/sessions/*/history*', async (route) => {
    await answered;
    await route.fulfill(down ? { status: 503 } : { json: { events: pageOf(friday.events), before: null, partial: false } });
  }));
  const { page, thread, conversation, desk } = session;
  const asked = conversation.getByText('Fix the keyboard focus when the menu closes.');
  await asked.waitFor();
  const initial = await asked.boundingBox();
  open();
  const again = conversation.getByRole('button', { name: fr('chat.olderFailed'), exact: true });
  await again.waitFor({ timeout: 5_000 });
  // In a short thread the retry button is inserted above the first message.
  const retry = (await again.boundingBox())!;
  const shifted = (await asked.boundingBox())!;
  assert.equal(shifted.x, initial!.x);
  assert.equal(shifted.y - initial!.y, retry.height + 12);
  assert.equal(await inSight(asked), true);
  desk.goOn(answer);
  await conversation.getByText('All three checks passed.').waitFor({ timeout: 5_000 });
  await cut(session, () => conversation.getByText(fr('chat.feed.offline')).waitFor({ timeout: 5_000 }));
  await again.waitFor({ timeout: 5_000 });
  down = false;
  await again.tap();
  await conversation.getByText('What happens when Escape closes the menu?').waitFor({ timeout: 5_000 });
  assert.equal(await conversation.getByRole('button', { name: /[Mm]essages précédents/ }).count(), 0, 'its first message is on screen');
  const empty = await thread.evaluate((log) => {
    log.scrollTop = 0;
    return log.querySelector('.st-chatMessage')!.getBoundingClientRect().top - log.getBoundingClientRect().top;
  });
  await page.screenshot({ path: '/shots/phone-first-of-all.png', animations: 'disabled' });
  assert.ok(empty < 20, `nothing empty above it: ${empty} px`);
});

test('should keep keyboard focus during a history update and show the log outline on Tab', async t => {
  const turn = tape('history-focus');
  turn.user('Review the menu.');
  turn.words('The menu keeps its place.');
  turn.done();
  const retry = past();
  let requests = 0;
  const { page, thread, conversation } = await opened(t, turn.events, ready =>
    ready.route('**/history*', async route => {
      if (++requests === 1) await route.fulfill({ status: 503 });
      else {
        await retry.answered;
        await route.fulfill({ json: { events: [], before: null, partial: false } });
      }
    }));
  t.after(retry.open);
  const older = conversation.getByRole('button', { name: fr('chat.olderFailed'), exact: true });
  await older.press('Enter');
  const loading = conversation.getByRole('button', { name: fr('chat.olderLoading'), exact: true });
  await loading.waitFor();
  assert.ok(await loading.evaluate(node => document.activeElement === node));
  retry.open();
  await loading.waitFor({ state: 'detached' });
  const focus = () => thread.evaluate(node => [document.activeElement === node, getComputedStyle(node).outlineStyle]);
  assert.deepEqual(await focus(), [true, 'none']);
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Tab');
  assert.deepEqual(await focus(), [true, 'solid']);
});

test('should say which session is not shared any more when the phone goes back to the list', async (t) => {
  const { page, desk, conversation } = await opened(t, menuReview(), short);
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

// Test the actual hit area, including the transparent part outside the artwork.
async function target(part: Locator, width: number, height: number, minimumWidth = false) {
  const hit = await part.evaluate((node, minimumWidth) => {
    const r = node.getBoundingClientRect();
    const x = r.x + r.width / 2 - 22;
    const y = r.y + r.height / 2 - 22;
    for (const dx of [1, 22, 43]) for (const dy of [1, 22, 43]) {
      if (!node.contains(document.elementFromPoint(x + dx, y + dy))) return [dx, dy, node.className];
    }
    return [minimumWidth && r.width >= 44 ? 44 : r.width, r.height];
  }, minimumWidth);
  assert.deepEqual(hit, [width, height]);
}

test('should fit one session header and composer with separate touch targets at 360 px', async (t) => {
  // The words of the approved drawing: the sides and the heights below are its own.
  const turn = tape('week');
  turn.user('Le menu perd le focus après Échap. Peux-tu vérifier la navigation au clavier ?');
  turn.words('Le menu se ferme mais le focus ne revient pas au bouton.');
  turn.tool('read', 'Read', { file_path: 'menu-focus.log' }, 'event,target');
  turn.tool('edit', 'Edit', { file_path: 'src/menu.ts', old_string: 'closeMenu()', new_string: 'closeMenu(); trigger.focus()' }, 'OK');
  turn.tool('test', 'Bash', { command: 'make test-ui SCOPE=menu' }, '3 passed');
  turn.words('Le focus revient sur le bouton d’ouverture. Les trois vérifications passent.');
  turn.done();
  const { page, desk, conversation } = await unspoken(t, async (ready) => {
    await ready.setViewportSize({ width: 360, height: 800 });
    await relay(ready, { 'shell-1': { summary: { activity: 'working' } } });
  });
  // The page sees the first question come: nothing was said before it, and nothing keeps a place above it.
  const [question, ...answer] = turn.events;
  desk.share([question]);
  await conversation.getByText('Le menu perd le focus après Échap.').waitFor({ timeout: 5_000 });
  desk.goOn(answer);
  await conversation.getByText('Les trois vérifications passent.').waitFor({ timeout: 5_000 });
  const bar = page.locator('[slot=header-actions]');
  const title = bar.locator('strong');
  const work = bar.getByRole('img', { name: fr('work.working') });
  await work.waitFor();
  await page.screenshot({ path: '/shots/phone-conversation-360.png', animations: 'disabled' });
  assert.equal(await bar.getByRole('button').count(), 0);
  assert.equal(await title.innerText(), name);
  const text = (await title.boundingBox())!;
  const dot = (await work.boundingBox())!;
  assert.ok(Math.abs(text.y + text.height / 2 - dot.y - dot.height / 2) < 2);
  assert.equal((await page.locator('header.st-appHeader').boundingBox())!.height, 64);
  const field = conversation.getByRole('textbox');
  assert.equal(await field.getAttribute('placeholder'), words('fr').write);
  await field.fill('Focus');
  assert.deepEqual(await field.evaluate(node => {
    const style = getComputedStyle(node);
    return [style.outlineStyle, style.borderWidth, style.boxShadow];
  }), ['none', '0px', 'none']);
  await target(sendOf(page), 44, 44);
  for (const action of [words('fr').copy, words('fr').edit]) {
    await target(conversation.getByRole('button', { name: action, exact: true }), 26, 24);
  }
  const box = (await field.boundingBox())!;
  assert.ok(box.x >= 8 && box.x + box.width <= 352 && box.y + box.height > 700);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 360);
});

test('should read the last answer aloud and keep Stop in reach at 320 px', async (t) => {
  const { page, conversation } = await opened(t, menuReview(), async (ready) => {
    await ready.setViewportSize({ width: 320, height: 640 });
    await ready.addInitScript(() => {
      const voices = ['fr-FR', 'en-US'].map(lang => ({ lang, localService: true, default: true }));
      Object.defineProperty(window, 'speechSynthesis', { value: Object.assign(new EventTarget(), { getVoices: () => voices, cancel() {}, speak() {} }) });
      Object.defineProperty(window, 'SpeechSynthesisUtterance', { value: class {} });
    });
    await ready.reload();
  });
  const read = conversation.getByRole('button', { name: new RegExp(`^${words('fr').read} · `) }).last();
  await target(read, 44, 44);
  await read.tap();
  const stop = conversation.locator('.reading button');
  await stop.waitFor({ timeout: 2_000 });
  await target(stop, 44, 44, true);
  await stop.tap();
  assert.ok(await stop.evaluate(node => node === document.activeElement && node.getAttribute('aria-disabled') === 'true'));
  await read.tap();
  await conversation.getByRole('button', { name: words('fr').edit, exact: true }).first().tap();
  await stop.waitFor({ state: 'hidden', timeout: 2_000 });
  const headphones = conversation.getByRole('button', { name: words('fr').handsFree, exact: true, pressed: false });
  await target(headphones, 44, 44);
  await headphones.tap();
  await conversation.getByRole('button', { name: words('fr').handsFree, exact: true, pressed: true }).waitFor({ timeout: 2_000 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
});

test('should give the field the rows of its text in a browser that gives it none, also when it comes back in sight', async (t) => {
  const { page, conversation } = await opened(t, menuReview(), async (ready) => {
    await ready.addInitScript(() => {
      const { supports } = CSS;
      CSS.supports = (...asked: string[]) => asked[0] !== 'field-sizing' && supports.apply(CSS, asked as [string]);
    });
    await ready.reload();
  });
  const field = conversation.locator('textarea');
  await field.evaluate(node => node.style.setProperty('field-sizing', 'fixed'));
  assert.equal(await field.evaluate(node => getComputedStyle(node).getPropertyValue('field-sizing')), 'fixed', 'the browser uses the fallback sheet');
  const height = () => field.evaluate((node) => new Promise((done) => {
    requestAnimationFrame(() => requestAnimationFrame(() => done(node.getBoundingClientRect().height)));
  }));
  const heights = [];
  for (const text of ['', 'one\ntwo\nthree', 'a line\n'.repeat(9), 'one']) { await field.fill(text); heights.push(await height()); }
  assert.deepEqual(heights, [28, 72, 116, 28], 'one row, three, five at most, then one');
  await page.getByRole('button', { name: fr('pane.navigation') }).tap();
  await field.evaluate((node: HTMLTextAreaElement) => { node.value = 'one\ntwo'; node.dispatchEvent(new Event('input', { bubbles: true })); });
  await page.keyboard.press('Escape');
  await page.locator('aside[slot=side-pane]').waitFor({ state: 'hidden' });
  // ResizeObserver runs after the field becomes measurable again.
  await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('#conversation textarea')?.rows === 2);
  assert.equal(await height(), 50, 'two lines on returning from the drawer');
});

/** The list on a phone of 360 px. */
async function listed(t: TestContext, rows: Record<string, { readonly name: string; readonly [field: string]: unknown }>) {
  const { live, page } = await liveBrowser(t, {}, 'fr-CA', 'light', { ...PHONE, viewport: { width: 360, height: 800 } });
  await relay(page, rows);
  const desk = await workstation(t, live, Object.keys(rows).sort(), 'state.active', { workspaceId: 'ws-live' });
  const row = (sid: string) => page.locator('[data-session-id]').and(page.getByRole('button', { name: new RegExp('^' + rows[sid].name + ' · ') }));
  await desk.next('term.open', frame => frame.sid === 'waiting' && frame.mode === 'observe');
  await page.getByRole('button', { name: fr('pane.navigation') }).tap();
  await row(Object.keys(rows)[0]).waitFor();
  const splitter = page.getByRole('separator', { name: fr('pane.resize') });
  const { width } = (await splitter.boundingBox())!;
  await target(splitter, width, 44);
  assert.equal(await splitter.evaluate(node => getComputedStyle(node, '::before').height), '3px');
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
  working: session('Terminal non rouvert après reprise, avec vérification sur mobile', 'working', {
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

/** What a screen reader says of a row after its title: its state ends its name, then its description comes. */
async function described(page: Page) {
  const { nodes } = await (await page.context().newCDPSession(page)).send('Accessibility.getFullAXTree');
  return (sid: keyof typeof sessions) => {
    const start = sessions[sid].name + ' · ';
    const { name, description } = nodes.find(({ role, name }) => role?.value === 'button' && String(name?.value).startsWith(start))!;
    return [String(name!.value).slice(start.length), description?.value].filter(Boolean).join(' ').replaceAll('\u00a0', ' ');
  };
}
const heightOf = async (part: Locator) => { const { y, height } = (await part.boundingBox())!; return { height, end: y + height }; };

test('should keep Decisions and its shortcut available through an unmatched search', async t => {
  const { page, desk } = await listed(t, sessions);
  await page.getByRole('button', { name: fr('pane.search'), exact: true }).tap();
  await page.getByRole('searchbox').fill('no such session');
  await page.getByText(fr('pane.noMatch')).waitFor();
  const decision = page.locator('.remote-request').filter({ hasText: sessions.waiting.name });
  assert.equal(await decision.isVisible(), true);
  const shortcut = page.locator('header').getByRole('button', { name: fr('pane.decisions') });
  assert.equal(await shortcut.isVisible(), true);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await shortcut.tap();
  await decision.tap();
  assert.equal(acquires(desk), 0);
});

test('should keep one line per session while exposing all details on a phone and in a narrow column', async (t) => {
  const { page, row } = await listed(t, sessions);
  const column = page.locator('aside[slot=side-pane]');
  assert.ok((await heightOf(column)).height > 700, 'the rail fills the phone below the toolbar');
  assert.equal(await page.getByText(fr('empty.open'), { exact: true }).isVisible(), false);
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
  assert.equal(said('waiting'), `attend ta réponse Opus 5.6 ${means} ${work} ${last('waiting')}`);
  assert.equal(said('stalled'), `sans progrès récent Opus 5.6 servi par GPT-5.4 contexte : reste 62 % passerelle : au repos ${work} ${last('stalled')}`);
  assert.equal(said('armed'), `au repos, boucle armée Opus 5.6 ${means} messages : 0 travaux : 0 ${last('armed')}`, 'none is said');
  assert.equal(said('finished'), `terminé Opus 5.6 ${last('finished')}`, 'nothing more is left of it');
  assert.equal(said('idle'), 'au repos', 'nothing stands in for what is unknown');
  assert.equal(await row('idle').getAttribute('data-tool'), '0');

  const legend = page.locator('.st-chatSessionList__legend');
  // The drawer becomes a column at 768 px, with new rows. The rows that a person sees, at each frame of each layout.
  const frames = await page.evaluateHandle(() => {
    const seen = { drawer: new Set<string>(), column: new Set<string>(), over: false };
    (function see() {
      if (seen.over) return;
      const panes = [...document.querySelectorAll('.remote-pane')].filter((pane) => pane.checkVisibility({ opacityProperty: true, visibilityProperty: true }));
      const rows = [...panes.at(-1)?.querySelectorAll('button[data-session-id]') ?? []].filter((row) => {
        const { width, height, left, right } = row.getBoundingClientRect();
        return width > 0 && height > 0 && left < innerWidth && right > 0 && row.checkVisibility({ opacityProperty: true, visibilityProperty: true });
      });
      seen[panes.at(-1)?.querySelector('dialog, [role="dialog"]') ? 'drawer' : 'column'].add(rows.map((row) => row.getAttribute('data-session-id')).sort().join(' '));
      requestAnimationFrame(see);
    })();
    return seen;
  });
  t.after(() => frames.evaluate((seen) => { seen.over = true; }).catch(() => {}));
  for (const width of [360, 768]) {
    await page.setViewportSize({ width, height: 900 });
    if (width === 768) await column.getByRole('dialog').waitFor({ state: 'detached' });
    // Found and measured in one step: a row that is replaced in between has no size.
    const drawn = await page.evaluate(() => [...document.querySelectorAll('button[data-session-id]')].map((item) => {
      const edge = item.getBoundingClientRect();
      const parts = [...item.children].filter(node => node.checkVisibility() && getComputedStyle(node).position !== 'absolute').map(node => node.getBoundingClientRect());
      const sign = item.querySelector('.st-chatSessionList__sign')!.getBoundingClientRect();
      return {
        name: item.getAttribute('aria-label')!, height: edge.height, sign: sign.left - edge.left,
        outside: parts.some(box => box.left < edge.left || box.right > edge.right || box.bottom > edge.bottom),
        splitLine: parts.some(box => Math.abs(box.top + box.height / 2 - (edge.top + edge.height / 2)) > 1),
      };
    }));
    assert.equal(drawn.length, Object.keys(sessions).length);
    t.diagnostic(`${width} px: ${drawn.map(({ name, height }) => `${name.slice(0, 12)} ${Math.round(height)}`).join(', ')}`);
    for (const { name, height, sign, outside, splitLine } of drawn) {
      assert.deepEqual({ outside, splitLine, height, sign }, { outside: false, splitLine: false, height: 44, sign: drawn[0].sign }, name);
    }
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    assert.ok((await heightOf(column)).end - (await heightOf(column.locator('.remote-pane'))).end <= 1, 'the list has the whole height of its column');
    await legend.scrollIntoViewIfNeeded();
    assert.equal(await inSight(legend), true, 'what these figures are is said under the last row');
    await page.screenshot({ path: `/shots/phone-status-${width}.png`, animations: 'disabled' });
  }
  const seen = await frames.evaluate((seen) => { seen.over = true; return [[...seen.drawer], [...seen.column]]; });
  const ids = await page.evaluate(() => [...document.querySelectorAll('.remote-pane button[data-session-id]')].map((row) => row.getAttribute('data-session-id')).sort().join(' '));
  assert.equal(ids.split(' ').length, Object.keys(sessions).length);
  assert.deepEqual(seen, [[ids], [ids]], 'each layout was seen, and no frame of it without the list');
  assert.equal(await legend.innerText(), (['sessions.sampled', 'sessions.overlap', 'sessions.seats'] as const).map(fr).join(' ') + '\n' + fr('sessions.sharedOnly'));
});

test('should move for a session at work alone, tell red without its colour, and open no session that is finished', async (t) => {
  const { page, desk, row } = await listed(t, sessions);
  const ring = (sid: string) => row(sid).locator('.st-chatSessionList__sign').evaluate((node) => getComputedStyle(node).outlineStyle);
  assert.deepEqual([await ring('waiting'), await ring('stuck'), await ring('stalled')], ['none', 'none', 'none']);
  const moving = () => page.locator('.remote-pane').evaluate((list) => list.getAnimations({ subtree: true })
    // The overflow shadow follows the finger. Only automatic motion should stop under reduced motion.
    .filter(animation => animation.timeline === document.timeline)
    .map(({ effect }) => (effect as KeyframeEffect).target!.closest('button')!.getAttribute('aria-label')));
  assert.deepEqual(await moving(), [sessions.working.name + ' · ' + fr('work.working')]);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  assert.deepEqual(await moving(), [], 'a person who asks for less motion sees the sign at rest');
  await row('finished').tap({ force: true });
  await row('idle').tap();
  assert.equal((await desk.next('term.open')).sid, 'idle');
  const bar = page.locator('[slot=header-actions]');
  await page.getByRole('button', { name: fr('pane.navigation') }).tap();
  await row('working').tap();
  assert.equal((await desk.next('term.open')).sid, 'working');
  await page.screenshot({ path: '/shots/phone-long-name.png', animations: 'disabled' });
  assert.ok((await heightOf(bar.locator('strong'))).height < 30, 'the longest name keeps to its line');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 360);
  await page.getByRole('button', { name: fr('pane.navigation') }).tap();
  const column = page.locator('aside[slot=side-pane]');
  await column.waitFor();
  assert.ok((await heightOf(column)).end - (await heightOf(column.locator('.remote-pane'))).end <= 1, 'the list that comes back over a session has the whole height too');
});

/** A session on the phone whose workstation tells no conversation. */
async function unspoken(t: TestContext, ready?: (page: Page) => Promise<unknown>) {
  const session = await opened(t, undefined, ready);
  const { live, page, desk, conversation } = session;
  await desk.next('x-sx-watch');
  desk.output('Welcome to Claude Code');
  assert.equal(await page.locator('.xterm').count(), 0);
  // The site waits this long for the workstation to tell a conversation.
  await live.pass(2_000);
  await conversation.getByText(fr('chat.feed.unavailable'), { exact: true }).waitFor({ timeout: 5_000 });
  return session;
}

test('should not ask to check the share of a session that has no message yet', async (t) => {
  const { page, desk, conversation } = await unspoken(t);
  await page.screenshot({ path: '/shots/phone-no-message.png' });
  assert.doesNotMatch(await page.locator('body').innerText(), /[Vv]érifie/);
  const asked: string[] = [];
  page.on('request', (request) => { if (request.url().includes('/history')) asked.push(request.url()); });
  const [question, ...answer] = menuReview();
  desk.share([question]);
  await conversation.getByText('Fix the keyboard focus when the menu closes.').waitFor({ timeout: 5_000 });
  await page.waitForTimeout(REST_MS + 500);
  assert.deepEqual(asked, [], 'the page knows that nothing came before, and asks nobody');
  desk.goOn(answer);
  await conversation.getByText('All three checks passed.').waitFor({ timeout: 5_000 });
  await page.screenshot({ path: '/shots/phone-first-message.png' });
  assert.doesNotMatch(await conversation.innerText(), /avant celui-ci|précédents/, 'nothing came before its first question');
});

test('should show a conversation shared late without a secondary history notice', async (t) => {
  const { page, desk, conversation } = await unspoken(t);
  // The workstation opens it with its last turn: the ones before are too long to come with it.
  desk.share(menuReview());
  await conversation.getByText('All three checks passed.').waitFor({ timeout: 5_000 });
  assert.doesNotMatch(await conversation.innerText(), /avant celui-ci/);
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
async function answering(t: TestContext, ask = command('make chart DAY=a'), title = ASKS, beforeOpen?: (page: Page) => Promise<unknown>,
  shareRevision?: string, locale: 'fr' | 'en' = 'fr') {
  const events = saveMenuTest(ask);
  const sent: { readonly approvalId: string; readonly argsDigest: string; readonly decision: string }[] = [];
  const grant = past();
  let reply = { status: 202, disposition: 'pending' };
  const session = await opened(t, events, async (page) => {
    await short(page);
    page.on('websocket', socket => socket.on('framereceived', ({ payload }) => {
      const frame = JSON.parse(String(payload));
      if (frame.t === 'term.ctl.state' && frame.state === 'granted') grant.open();
    }));
    await page.route('**/answers', async (route) => {
      assert.equal(route.request().headers()['x-remote-locked-offers'], undefined);
      const { approvalId } = sent[sent.push(route.request().postDataJSON()) - 1];
      await route.fulfill({ status: reply.status, json: { approvalId, disposition: reply.disposition } });
    });
    // The page keeps the fetch that it finds as it opens.
    await page.addInitScript(() => {
      const { fetch } = window;
      const takes = { completePermissionContext: 'installed-qualified', permissionResponse: 'installed-qualified' };
      const handled = ({ data, ...row }: any) => ({ ...row, data: data?.state === 'capabilities' ? { ...data, ...takes }
        : data?.reason === 'choices-unavailable' ? { ...data, reason: undefined, approvalId: 'handle-' + data.displayId } : data });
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
    await beforeOpen?.(page);
    await page.reload();
    await page.evaluate(() => {
      // How long after the last card a finger came, by the clock of the page.
      let came = 0;
      new MutationObserver((changes) => {
        if (changes.some(({ addedNodes }) => [...addedNodes].some((node) => node instanceof Element &&
          (node.matches('.st-chatPermission') || node.querySelector('.st-chatPermission'))))) came = performance.now();
      }).observe(document.body, { childList: true, subtree: true });
      addEventListener('pointerdown', ({ timeStamp }) => { document.body.dataset.late = String(timeStamp - came); }, true);
    });
  }, shareRevision, locale);
  const { page, desk, conversation } = session;
  const request = conversation.locator('.st-chatRequest').filter({ hasText: title });
  const yes = request.getByRole('button', { name: words('fr').allow });
  const granted = () => grant.answered;
  let [last, at] = ['save', events.length];
  const over = () => ({ type: 'status', streamId: 'report', sequence: ++at, data: { state: 'approval_resolved', displayId: last, outcome: 'cancelled' } }) as ChatEvent;
  await request.waitFor({ timeout: 5_000 });
  await page.waitForTimeout(READ_MS);
  return {
    ...session, request, yes, sent, granted,
    answers(next: typeof reply) { reply = next; },
    /** It was answered on the workstation. */
    end() { desk.goOn([over()]); },
    /** Another request comes at once in its place, and is on screen. */
    async next(name: string, seen = 'make chart DAY=' + name, ask = command(seen)) {
      const before = over();
      last = name;
      desk.goOn([before, { ...events.at(-1)!, sequence: ++at, data: { ...events.at(-1)!.data, ...ask, displayId: name, toolCallId: name } } as ChatEvent]);
      await request.getByText(seen, { exact: true }).waitFor({ timeout: 5_000 });
    },
    late: () => page.evaluate(() => Number(document.body.dataset.late)),
  };
}

test('should take control and send one answer for a double tap, and keep its line once the request is over', async (t) => {
  const { page, desk, conversation, request, yes, sent, end, answers } = await answering(t);
  await page.screenshot({ path: '/shots/phone-answer.png', animations: 'disabled' });
  assert.equal(await inSight(request), true, 'from its title to its last button');
  answers({ status: 200, disposition: 'applied' });
  desk.says.control = 'later';
  await target(conversation.getByRole('button', { name: fr('chat.stop'), exact: true }), 44, 44);
  const { x, y } = await middle(yes);
  await page.touchscreen.tap(x, y);
  await page.touchscreen.tap(x, y);
  await desk.next('term.ctl', ({ action }) => action === 'acquire');
  assert.deepEqual(sent, [], 'the answer waits for the grant');
  assert.equal(desk.all('term.ctl').filter(({ action }) => action === 'acquire').length, 1);
  desk.grant();
  const said = conversation.getByText(fr('chat.answer.applied'), { exact: true });
  await said.waitFor({ timeout: 5_000 });
  await page.screenshot({ path: '/shots/phone-answer-applied.png', animations: 'disabled' });
  await page.touchscreen.tap(x, y);
  assert.deepEqual(sent.map(({ approvalId, decision }) => [approvalId, decision]), [['handle-save', 'allow-once']]);
  end();
  await request.waitFor({ state: 'detached', timeout: 5_000 });
  await page.screenshot({ path: '/shots/phone-answer-over.png', animations: 'disabled' });
  assert.equal(await inSight(said), true, 'the line stays when the card goes');
});

for (const disposition of ['applied', 'refused', 'uncertain'] as const) test('should deny once and show ' + disposition, async t => {
  const { request, desk, answers, sent, conversation, page, yes } = await answering(t);
  answers({ status: 200, disposition });
  const deny = request.getByRole('button', { name: words('fr').deny });
  assert.deepEqual((await request.locator('.st-chatPermission__actions button').allTextContents()).map(text => text.trim()),
    [words('fr').allow, words('fr').deny]);
  assert.ok((await yes.boundingBox())!.x < (await deny.boundingBox())!.x);
  const { x, y } = await middle(deny);
  await page.touchscreen.tap(x, y);
  const status = fr(`chat.answer.${disposition}`);
  await conversation.getByText(status, { exact: true }).waitFor();
  await page.touchscreen.tap(x, y);
  assert.equal(acquires(desk), 1);
  assert.deepEqual(sent.map(answer => answer.decision), ['deny']);
});

test('should send nothing when B replaces A under the finger: pressed at 260 ms, released at 900 ms', async (t) => {
  const { page, context, yes, sent, next, late } = await answering(t);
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
  await page.getByText(fr('chat.answer.sent'), { exact: true }).waitFor({ timeout: 5_000 });
  assert.deepEqual(sent.map(({ approvalId }) => approvalId), ['handle-d'], 'at the same place, a moment later');
});

for (const step of ['before the acquire reaches the server', 'before the workstation grants control']) test(`should send nothing when B replaces A ${step}`, async (t) => {
  const wire: { resume?: () => void } = {};
  const beforeServer = step === 'before the acquire reaches the server';
  let intercepted = false;
  const { page, desk, conversation, request, yes, sent, next, granted } = await answering(t, undefined, undefined, async (page) => {
    if (!beforeServer) return;
    await page.routeWebSocket('**/ws/v1', socket => {
      const server = socket.connectToServer();
      const queued: (string | Buffer)[] = [];
      socket.onMessage(message => {
        const { t, action } = JSON.parse(String(message));
        if (!intercepted && t === 'term.ctl' && action === 'acquire') {
          intercepted = true;
          wire.resume = () => { for (const frame of queued.splice(0)) server.send(frame); };
        }
        if (wire.resume) queued.push(message);
        else server.send(message);
      });
    });
  });
  desk.says.control = 'later';
  await yes.tap();
  await request.getByText(fr('control.requesting'), { exact: true }).waitFor({ timeout: 5_000 });
  await page.screenshot({ path: '/shots/phone-answer-asking.png', animations: 'disabled' });
  if (beforeServer) {
    await next('b');
    assert.equal(desk.count('term.ctl'), 0);
    assert.ok(wire.resume);
    wire.resume();
    delete wire.resume;
  }
  await desk.next('term.ctl', ({ action }) => action === 'acquire');
  if (!beforeServer) await next('b');
  desk.grant();
  await granted();
  await page.waitForTimeout(READ_MS);
  await page.screenshot({ path: '/shots/phone-answer-replaced.png', animations: 'disabled' });
  assert.equal(await inSight(conversation.getByText(fr('chat.answer.unsent'), { exact: true })), true);
  assert.deepEqual(sent, []);
  await yes.tap();
  await conversation.getByText(fr('chat.answer.sent'), { exact: true }).waitFor({ timeout: 5_000 });
  assert.deepEqual(sent.map(({ approvalId }) => approvalId), ['handle-b']);
});

test('should send nothing later when control is refused', async (t) => {
  const { page, desk, request, yes, sent } = await answering(t);
  desk.says.control = 'refused-held';
  await yes.tap();
  await request.getByText(fr('chat.answer.unsent'), { exact: true }).waitFor({ timeout: 5_000 });
  await page.screenshot({ path: '/shots/phone-answer-refused.png', animations: 'disabled' });
  desk.says.control = 'granted';
  await page.waitForTimeout(READ_MS);
  assert.equal(acquires(desk), 1);
  assert.deepEqual(sent, []);
  await yes.tap();
  await request.getByText(fr('chat.answer.sent'), { exact: true }).waitFor({ timeout: 5_000 });
  assert.equal(sent.length, 1, 'another tap is needed');
});

test('should send nothing when the key typed first: the card goes', async (t) => {
  const { page, desk, conversation, request, yes, sent, end, granted } = await answering(t);
  desk.says.control = 'later';
  await yes.tap();
  await desk.next('term.ctl', ({ action }) => action === 'acquire');
  end();
  await request.waitFor({ state: 'detached', timeout: 5_000 });
  desk.grant();
  await granted();
  await page.waitForTimeout(READ_MS);
  assert.deepEqual(sent, []);
  assert.equal(await conversation.getByText(fr('chat.answer.unsent'), { exact: true }).isVisible(), true);
});

test('should scroll a long command to its last word with the answer still in reach', async (t) => {
  const { page, request, yes } = await answering(t, command('make chart DAY=1 && '.repeat(200) + 'echo LAST'));
  const frame = request.locator('pre');
  const more = request.getByText(fr('chat.answer.more'), { exact: true });
  await more.waitFor();
  assert.equal(await inSight(request), true);
  assert.equal(await yes.isEnabled(), true);
  assert.equal(await yes.getAttribute('aria-disabled'), null);
  assert.ok((await frame.textContent())!.endsWith('echo LAST'));
  const place = await yes.boundingBox();
  const { x, y, width, height } = (await frame.boundingBox())!;
  const left = () => frame.evaluate(node => node.scrollWidth - node.clientWidth - node.scrollLeft);
  assert.ok(await left() > 24);
  await swipe(page, { x: x + width - 12, y: y + height / 2 }, { x: 24 - width });
  assert.ok(await frame.evaluate(node => node.scrollLeft > 0));
  assert.ok(await more.isVisible());
  await frame.evaluate(node => node.scrollLeft = node.scrollWidth);
  assert.ok(await left() < 1);
  await more.waitFor({ state: 'hidden' });
  assert.deepEqual(await yes.boundingBox(), place, 'the decision stays in reach');
});

test('should keep the reading hint until the last line of a multiline command', async t => {
  const { request, yes } = await answering(t, command('echo chart\n'.repeat(40) + 'echo LAST'));
  const more = request.getByText(fr('chat.answer.more'), { exact: true });
  await more.waitFor();
  const frame = request.locator('pre');
  const place = await yes.boundingBox();
  await frame.evaluate(node => node.scrollTop = node.scrollHeight / 3);
  assert.ok(await more.isVisible());
  await frame.evaluate(node => node.scrollTop = node.scrollHeight);
  await more.waitFor({ state: 'hidden' });
  assert.deepEqual(await yes.boundingBox(), place);
});

function databaseQuestion() {
  const options = [
    { label: 'PostgreSQL (Recommended)', description: 'The one of the site: the tests take two minutes more.' }, { label: 'SQLite', description: 'Nothing to install.' }, { label: 'None', description: '' },
  ];
  const target = JSON.stringify({ questions: [{ question: 'Which base do the tests use?', header: 'Base', multiSelect: false, options }] });
  return { toolName: 'AskUserQuestion', target, detail: 'Which base do the tests use?' };
}
const questionIn = (locale: 'fr' | 'en') => messages['chat.ask.question'][locale].replace('{agent}', messages['chat.agent'][locale]);
const questionTitle = questionIn('fr');

test('should answer a question by confirming a selected option, as the place that it has in the list', async (t) => {
  const { page, request, sent } = await answering(t, databaseQuestion(), questionTitle);
  await page.screenshot({ path: '/shots/phone-answer-question.png', animations: 'disabled' });
  assert.equal(await inSight(request), true);
  const sqlite = request.getByRole('radio', { name: /SQLite/ });
  await sqlite.tap();
  assert.ok(await sqlite.isChecked());
  assert.equal(sent.length, 0, 'choosing alone does not submit');
  await request.getByRole('button', { name: fr('confirmation.confirm'), exact: true }).tap();
  await request.getByText(fr('chat.answer.sent'), { exact: true }).waitFor({ timeout: 5_000 });
  await page.screenshot({ path: '/shots/phone-answer-question-sent.png', animations: 'disabled' });
  assert.deepEqual(sent.map(({ approvalId, argsDigest, ...answer }) => answer), [{ decision: 'allow-once', answers: [{ options: [1] }] }]);
});

test('should decline a question when Cancel is tapped', async (t) => {
  const { request, sent } = await answering(t, databaseQuestion(), questionTitle);
  await request.getByRole('button', { name: fr('chat.answer.cancelLabel'), exact: true }).tap();
  await request.getByText(fr('chat.answer.sent'), { exact: true }).waitFor({ timeout: 5_000 });
  assert.deepEqual(sent.map(({ approvalId, argsDigest, ...answer }) => answer), [{ decision: 'deny' }]);
});

const option = (label: string, description = '') => ({ label, description });
/** One call with a question of each kind. */
const four = [
  JSON.parse(databaseQuestion().target).questions[0],
  { question: 'Which tests run on each change?', header: 'Tests', multiSelect: true,
    options: [option('Unit', 'The menu alone.'), option('Screen', 'The page in a browser.'), option('Site', 'The page with its site.')] },
  { question: 'What is the new file called?', header: 'Name', multiSelect: false, options: [option('menu-focus'), option('menu-escape')] },
  { question: 'When does it go out?', header: 'Release', multiSelect: false, options: [option('Today', 'With the change of the menu.'), option('Next week')] },
];
const asking = (...questions: typeof four) => ({ toolName: 'AskUserQuestion', target: JSON.stringify({ questions }), detail: questions[0].question });
/** The card is on the screen from its title to its last line. The page is kept as it is then, in both colours. */
async function pictured(page: Page, request: Locator, name: string, width: number, height = 844) {
  await page.setViewportSize({ width, height });
  await page.evaluate(() => document.fonts.ready.then(() => {}));
  await request.scrollIntoViewIfNeeded();
  assert.deepEqual([await inSight(request), await page.evaluate(() => document.documentElement.scrollWidth)], [true, width], name);
  for (const mode of ['light', 'dark']) {
    await page.evaluate((value) => { document.documentElement.dataset.colorMode = value; }, mode);
    await page.screenshot({ path: `/shots/remote-question-${name}-${width}-${mode}.png`, animations: 'disabled' });
  }
}

for (const locale of ['fr', 'en'] as const) for (const width of [390, 1440]) test(`should show and answer four questions at ${width} in ${locale}`, async (t) => {
  const { page, conversation, request, sent, next } = await answering(t, asking(four[0]), questionIn(locale), undefined, undefined, locale);
  const labels = words(locale);
  const picture = (name: string, height?: number) => pictured(page, request, locale === 'fr' ? name : `${name}-en`, width, height);
  const checkChoices = (header: string, hintGaps: number[]) => request.evaluate(node => {
    const find = (selector: string) => node.querySelector(selector)!;
    const rect = (selector: string) => find(selector).getBoundingClientRect();
    const title = rect('legend');
    const hint = node.querySelector('fieldset > p.st-chatQuestion__meta')?.getBoundingClientRect();
    const first = rect('[data-option-id="0"]');
    const last = rect('[data-option-id="2"]');
    const free = rect('[data-field-id="words-0"] > label');
    const header = find('legend > .st-chatQuestion__meta:first-child');
    const prompt = rect('legend > span:not(.st-chatQuestion__meta)');
    const alignment = Array.from(node.querySelectorAll('label[data-option-id]')).map(choice => {
      const input = choice.querySelector('input')!.getBoundingClientRect();
      const text = choice.querySelector('.st-chatQuestion__stack > span:first-child')!;
      return Math.abs(input.top + input.height / 2 - text.getBoundingClientRect().top - parseFloat(getComputedStyle(text).lineHeight) / 2);
    });
    return { gaps: hint ? [hint.top - title.bottom, first.top - hint.bottom] : [first.top - title.bottom],
      freeGap: free.top - last.bottom, header: header.textContent, above: header.getBoundingClientRect().bottom <= prompt.top,
      centered: alignment.every(offset => offset < 1),
      sizes: ['legend', '[data-option-id="0"] .st-chatQuestion__stack > span:first-child', '[data-option-id="0"] .st-chatQuestion__meta']
        .map(selector => getComputedStyle(find(selector)).fontSize) };
  }).then(layout => assert.deepEqual(layout, { gaps: hintGaps, freeGap: 16, header, above: true, centered: true,
    sizes: ['15px', '15px', width === 390 ? '14px' : '13px'] }));
  const composer = conversation.locator('.compose');
  const field = composer.getByRole('textbox', { name: labels.write });
  assert.equal(await field.getAttribute('placeholder'), messages['chat.question'][locale]);
  assert.equal(await composer.getByText(locale === 'fr' ? 'Inconnu' : 'Unknown', { exact: true }).count(), 0);
  assert.equal(await composer.locator('.setting').count(), 0);
  assert.deepEqual([await request.getByRole('radio').count(), await request.getByRole('checkbox').count()], [3, 0]);
  await picture('one');
  await checkChoices('Base', [12]);
  const waiting = page.locator('.remote-name').getByRole('img', { name: messages['work.waiting'][locale], exact: true });
  assert.deepEqual(await waiting.evaluate(mark => {
    const dot = getComputedStyle(mark, '::before');
    return [dot.width, dot.height, dot.borderRadius];
  }), ['8px', '8px', '50%']);
  const sqlite = request.getByRole('radio', { name: /SQLite/ });
  const alternative = request.getByRole('textbox', { name: labels.alternative });
  await sqlite.tap();
  await alternative.fill('MariaDB');
  assert.equal(await sqlite.isChecked(), false);
  await sqlite.tap();
  assert.equal(await alternative.inputValue(), 'MariaDB');
  await alternative.fill('');
  await next('several', four[1].question, asking(four[1]));
  assert.deepEqual([await request.getByRole('radio').count(), await request.getByRole('checkbox').count()], [0, 3]);
  await request.getByText(labels.several, { exact: true }).waitFor();
  await picture('several');
  const buttons = request.locator('.st-chatQuestion__actions').getByRole('button');
  assert.deepEqual((await buttons.allTextContents()).map(text => text.trim()),
    [messages['confirmation.confirm'][locale], messages['confirmation.cancel'][locale]]);
  assert.equal(await request.getByRole('button', { name: messages['chat.answer.cancelLabel'][locale], exact: true }).count(), 1);
  await checkChoices('Tests', [8, 8]);
  const layout = await buttons.evaluateAll(nodes => {
    const [first, last] = nodes.map(node => node.getBoundingClientRect());
    const row = nodes[0].parentElement!.getBoundingClientRect();
    const [before, after] = [first.left - row.left, row.right - last.right];
    return { sizes: nodes.map(node => getComputedStyle(node).fontSize),
      oneRow: first.top === last.top && first.right < last.left,
      centered: Math.abs(before - after) < 1,
      halves: Math.abs(first.width - last.width) < 1 && before < 1 && after < 1,
      natural: nodes.every(button => {
        const text = document.createRange();
        text.selectNodeContents(button);
        const style = getComputedStyle(button);
        const paddingAndBorder = [style.paddingLeft, style.paddingRight, style.borderLeftWidth, style.borderRightWidth]
          .reduce((total, size) => total + parseFloat(size), 0);
        const natural = Math.max(parseFloat(style.minWidth), text.getBoundingClientRect().width + paddingAndBorder);
        return Math.abs(button.getBoundingClientRect().width - natural) < 1;
      }),
      touch: nodes.every(node => {
        const { width, height } = node.getBoundingClientRect();
        return width >= 44 && height >= 44;
      }),
      textOnly: nodes.every(node => node.children.length === 0) };
  });
  assert.deepEqual(layout, { sizes: ['13px', '13px'], oneRow: true, centered: true, halves: width === 390,
    natural: width === 1440, touch: true, textOnly: true });
  await next('four', four[3].question, asking(...four));
  await picture('four', 1_600);
  assert.deepEqual(await request.locator('form fieldset:not(:first-child)').evaluateAll(fields => fields.map(field => {
    const before = field.previousElementSibling!.getBoundingClientRect();
    const legend = field.querySelector('legend')!.getBoundingClientRect();
    const line = getComputedStyle(field, '::before');
    return [legend.top - before.bottom, line.borderBlockStartWidth, line.borderBlockStartStyle];
  })), Array.from({ length: 3 }, () => [24, '1px', 'solid']));
  await page.setViewportSize({ width, height: 844 });
  for (const label of ['SQLite', 'Site', 'Unit', 'Today']) await request.getByText(label, { exact: true }).tap();
  const send = async () => {
    const answer = request.getByRole('button', { name: messages['confirmation.confirm'][locale], exact: true });
    await answer.scrollIntoViewIfNeeded();
    await page.waitForTimeout(READ_MS);
    await answer.tap();
  };
  await send();
  await request.getByText(labels.each.replace('{header}', 'Name'), { exact: true }).waitFor({ timeout: 5_000 });
  assert.deepEqual(sent, [], 'one question has no answer yet');
  await alternative.nth(2).fill('menu-keyboard');
  await alternative.first().fill('MariaDB');
  await sqlite.tap();
  await send();
  await request.getByText(labels.each.replace('{header}', 'Base'), { exact: true }).waitFor({ timeout: 5_000 });
  assert.deepEqual(sent, [], 'a selected option and written answer cannot leave together');
  await alternative.first().fill('');
  await send();
  await request.getByText(messages['chat.answer.sent'][locale], { exact: true }).waitFor({ timeout: 5_000 });
  assert.deepEqual(sent.map(({ approvalId, argsDigest, ...answer }) => answer), [{ decision: 'allow-once',
    answers: [{ options: [1] }, { options: [0, 2] }, { options: [], words: 'menu-keyboard' }, { options: [0] }] }]);
});

for (const locale of ['fr', 'en'] as const) test(`should show workstation questions in ${locale} until the tool line returns`, async (t) => {
  const asked = four.slice(0, 2);
  const turn = tape('report');
  turn.user('Add a regression test for Escape.');
  turn.tool('ask', 'AskUserQuestion', { questions: asked });
  // The workstation knows that the agent waits, and not for what.
  turn.emit('status', { ...saveMenuTest().at(-1)!.data, toolName: 'unknown', target: 'terminal', scope: 'terminal', detail: 'permission prompt' });
  const { page, desk, conversation, call } = await opened(t, turn.events, undefined, undefined, locale);
  const request = conversation.locator('.st-chatRequest').filter({ hasText: questionIn(locale) });
  const instruction = messages['chat.ask.terminal'][locale];
  await request.waitFor({ timeout: 5_000 });
  assert.deepEqual(await request.locator('.argument code').allTextContents(), asked.flatMap(({ question, options }) =>
    [question, ...options.map(({ label, description }: ReturnType<typeof option>) => '• ' + label + (description && ' — ' + description))]));
  assert.deepEqual([await request.getByText(instruction, { exact: true }).count(), await request.getByRole('button').count()], [1, 0]);
  assert.equal(await conversation.locator('.compose textarea').getAttribute('placeholder'), instruction);
  assert.equal(await call('AskUserQuestion').count(), 0);
  for (const width of [390, 1440]) {
    await pictured(page, request, locale === 'fr' ? 'workstation' : 'workstation-en', width);
    assert.deepEqual(await request.evaluate(node => {
      const style = (selector: string) => getComputedStyle(node.querySelector(selector)!);
      const [first, second] = node.querySelectorAll('.argument');
      return [style('.argument strong').fontSize, style('.argument .prompt').fontSize, style('.argument .prompt').fontWeight,
        style('.argument .description').fontSize, second.getBoundingClientRect().top + parseFloat(getComputedStyle(second).paddingTop) +
        second.clientTop - first.getBoundingClientRect().bottom, getComputedStyle(second).borderBlockStartWidth];
    }), ['11px', '15px', '600', width === 390 ? '14px' : '13px', 24, '1px']);
  }
  turn.emit('status', { state: 'approval_resolved', displayId: 'save', outcome: 'cancelled' });
  desk.goOn(turn.events.slice(-1));
  await request.waitFor({ state: 'detached', timeout: 5_000 });
  await call('AskUserQuestion').getByRole('button', { name: new RegExp(`${messages['chat.tool.running'][locale]}$`) }).waitFor({ timeout: 5_000 });
});

test('should draw a sign that no one sees apart from the same letters typed in the command', async (t) => {
  const { page, request } = await answering(t, command('rm -r "week 50\u00a0" # not "week 50\\u00a0"\r\nls\u3164-a \u202e# olleh'));
  const code = request.locator('.st-chatPermission__desc code');
  const value = await code.innerText();
  assert.equal(value, 'rm -r "week 50⟦caractère invisible U+00A0⟧" # not "week 50\\u00a0"⟦caractère invisible U+000D⟧\n' +
    'ls⟦caractère invisible U+3164⟧-a ⟦caractère invisible U+202E⟧# olleh');
  assert.equal(await inSight(code), true);
  const signs = code.getByRole('img');
  assert.deepEqual(await signs.evaluateAll(nodes => nodes.map(node => {
    const style = getComputedStyle(node);
    return [node.getAttribute('aria-label'), style.borderInlineStartStyle, style.borderInlineStartWidth];
  })), ['00A0', '000D', '3164', '202E'].map(id => ['caractère invisible U+' + id, 'solid', '1px']));
  assert.ok(await inSight(signs.first()));
  assert.equal(await code.evaluate(node => getComputedStyle(node).borderInlineStartStyle), 'none');
  await page.screenshot({ path: '/shots/phone-answer-signs.png', animations: 'disabled' });
});

for (const width of [1440, 390]) test('should show the repository and preserve the focused text position at ' + width, async t => {
  const { live, page } = await liveBrowser(t, {}, 'fr-CA', 'light', { viewport: { width, height: 844 }, hasTouch: width === 390 });
  await relay(page, { 'shell-1': { role: 'conductor' } });
  await workstation(t, live, ['shell-1'], 'state.active', { workspaceId: 'ws-live', name: 'ds' }, menuReview());
  const row = page.locator('button[data-session-id]').first();
  await row.click();
  const field = page.locator('#conversation textarea');
  await field.fill('Focus');
  const send = sendOf(page).and(page.locator(':enabled'));
  await send.waitFor({ timeout: 5000 });
  await page.evaluate(() => document.fonts.ready.then(() => {}));
  for (const mode of ['light', 'dark']) {
    await page.evaluate(value => document.documentElement.dataset.colorMode = value, mode);
    const title = page.locator('.remote-name');
    assert.equal(await title.getAttribute('title'), 'Live Workspace · ds');
    assert.ok(await title.evaluate(node => Array.from(node.children).every(part => part.scrollWidth <= part.clientWidth)));
    await field.blur();
    const box = await field.boundingBox();
    if (width === 390) await field.tap();
    else await field.click();
    const outline = () => field.evaluate(node => {
      const style = getComputedStyle(node);
      return [style.outlineStyle, style.boxShadow, style.borderWidth];
    });
    assert.deepEqual(await outline(), ['none', 'none', '0px']);
    await page.keyboard.press('Tab');
    assert.ok(await page.getByRole('button', { name: words('fr').handsFree }).evaluate(node => node === document.activeElement));
    await page.keyboard.press('Tab');
    assert.ok(await send.evaluate(node => node === document.activeElement));
    assert.equal(await send.evaluate(node => getComputedStyle(node).outlineStyle), 'solid');
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Shift+Tab');
    assert.ok(await field.evaluate(node => node === document.activeElement));
    assert.deepEqual(await outline(), ['none', 'none', '0px']);
    assert.deepEqual(await field.boundingBox(), box);
  }
});

for (const width of [390, 1440]) test('should update only the last answer model beside an open request at ' + width, async t => {
  const question = width === 1440;
  const { page, desk, live, conversation, request, sent, yes } = await answering(t,
    question ? databaseQuestion() : command('make chart'), question ? questionTitle : ASKS, undefined, 'a'.repeat(22));
  await page.setViewportSize({ width, height: 844 });
  await page.evaluate(() => document.fonts.ready.then(() => {}));
  if (question) await request.getByText('SQLite', { exact: true }).tap();
  const card = await request.elementHandle();
  // The card of a question has fields of its own.
  const field = conversation.getByRole('textbox', { name: words('fr').write });
  await field.fill('My draft');
  await field.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(3, 3));
  const model = conversation.getByRole('group', { name: 'Modèle de la dernière réponse', exact: true });
  const update = async (id?: string) => {
    desk.summary('shell-1', id);
    // Advance the broker's coalescing clock until the notice has crossed the socket.
    const timer = setInterval(() => live.clock.advance(1000), 50);
    try {
      if (id) await model.getByText(id.includes('opus') ? 'Opus 4.6' : 'Sonnet 4.5', { exact: true }).waitFor();
      else await model.waitFor({ state: 'detached' });
    } finally { clearInterval(timer); }
  };
  const send = sendOf(page);
  for (const mode of ['light', 'dark']) {
    await page.evaluate(value => document.documentElement.dataset.colorMode = value, mode);
    assert.equal(await model.count(), 0);
    const place = await send.boundingBox();
    assert.ok(place);
    await update('claude-opus-4-6[1m]');
    assert.equal(await model.getAttribute('title'), 'Modèle de la dernière réponse');
    assert.ok(await model.locator('svg').isVisible());
    assert.ok(await model.evaluate(el => !el.closest('button,[role=button]') && el.tabIndex < 0));
    assert.deepEqual(await send.boundingBox(), place);
    await update('claude-sonnet-4-5');
    assert.deepEqual(await send.boundingBox(), place);
    assert.ok(await request.evaluate((el, before) => el === before, card));
    if (question) assert.equal(await request.getByRole('radio', { name: /SQLite/ }).isChecked(), true);
    else assert.ok(await yes.isEnabled());
    assert.deepEqual(await field.evaluate((el: HTMLTextAreaElement) =>
      [el === document.activeElement, el.value, el.selectionStart, el.selectionEnd]), [true, 'My draft', 3, 3]);
    assert.deepEqual([desk.all('term.ctl'), sent, desk.typed()], [[], [], '']);
    await page.screenshot({ path: '/shots/model-' + width + '-' + mode + '.png', animations: 'disabled' });
    await update();
  }
  await update('claude-opus-4-6');
  desk.drop();
  await model.waitFor({ state: 'detached' });
  assert.equal(await field.inputValue(), 'My draft');
});

test('a platform authenticator creates and uses the dedicated Remote key on the listed origin', async t => {
  const { page, context, origin } = await liveBrowser(t, {}, 'en-US', 'light', { ...PHONE, viewport: { width: 390, height: 900 } });
  assert.equal(origin, 'https://preprod.remote.sent-tech.ca');
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', { options: {
    protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true,
    automaticPresenceSimulation: true,
  } });
  t.after(() => cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId }).catch(() => {}));
  const modulePath = '/phone-key-fixture.js';
  const source = stripTypeScriptTypes(readFileSync(new URL('../../src/ui/phone-key.ts', import.meta.url), 'utf8'));
  await page.route(origin + modulePath, route => route.fulfill({ contentType: 'text/javascript', body: source }));
  const options = { modulePath, nonce: Buffer.alloc(32, 1).toString('base64url'), user: Buffer.alloc(16, 2).toString('base64url') };
  await page.evaluate(async ({ modulePath, nonce, user }) => {
    const { phoneOrigin, createPhoneKey, usePhoneKey } = await import(modulePath);
    if (phoneOrigin(window) !== location.origin) throw new Error('listed origin missing');
    const signal = new AbortController().signal;
    let created: { id: string } | undefined;
    const output = document.body.appendChild(document.createElement('output'));
    for (const name of ['Create test key', 'Use test key']) {
      const button = document.body.appendChild(document.createElement('button'));
      button.textContent = name;
      button.addEventListener('click', async () => {
        try {
          if (!created) {
            created = await createPhoneKey(window, location.hostname, { nonce, user }, signal);
            output.value = 'created';
          } else {
            const proof = await usePhoneKey(window, location.hostname, nonce, 'all', created.id, new Uint8Array(32), signal);
            output.value = proof.id === created.id && proof.user === user ? 'verified' : 'wrong credential';
          }
        } catch (error) { output.value = String(error); }
      });
    }
  }, options);
  await page.getByRole('button', { name: 'Create test key' }).tap();
  await page.getByText('created', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Use test key' }).tap();
  await page.getByText('verified', { exact: true }).waitFor();
  const { credentials } = await cdp.send('WebAuthn.getCredentials', { authenticatorId });
  assert.equal(credentials.length, 1);
  assert.equal(credentials[0].rpId, 'preprod.remote.sent-tech.ca');
  assert.equal(credentials[0].isResidentCredential, true);
});
