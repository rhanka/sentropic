// A real conversation read on a phone, with one finger: each test starts from what a person could not do
// on the page of a real trial. 412 px wide, on the page as it is built and served.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { Page } from 'playwright';
import type { ChatEvent } from '../../src/ui/chat/reader.ts';
import { messages } from '../../src/ui/i18n/messages.ts';
import type { MessageKey } from '../../src/ui/i18n/messages.ts';
import { PHONE, liveBrowser, swipe } from '../fixtures/live/chromium.ts';
import { workstation } from '../fixtures/live/peers.ts';
import { tape, weeklyReport } from '../fixtures/ui/tape.ts';

const name = 'Weekly report';
const fr = (key: MessageKey) => messages[key].fr;

/** The session of `events` opened with a tap. `ready` comes before it, once the page is there. */
async function opened(t: TestContext, events?: readonly ChatEvent[], ready: (page: Page) => Promise<void> = async () => {}) {
  const browser = await liveBrowser(t, {}, 'fr-CA', 'light', PHONE);
  const { live, page } = browser;
  await ready(page);
  const desk = await workstation(t, live, ['shell-1'], 'state.active', { workspaceId: 'ws-live', name }, events);
  await page.getByRole('button', { name, exact: true }).tap();
  const conversation = page.locator('#conversation');
  const thread = conversation.getByRole('log');
  const call = (tool: string) => conversation.locator('.st-chatToolCall', { has: page.getByText(tool, { exact: true }) });
  return { ...browser, desk, conversation, thread, call, open: (tool: string) => call(tool).getByRole('button').tap() };
}

test('should open the line under the finger, also when it is the last one in sight', async (t) => {
  const turn = tape('files');
  turn.user('Read each file of the report.');
  for (let at = 1; at <= 40; at++) turn.tool('file-' + at, 'Read', { file_path: `data/day-${at}.csv` }, 'day,total');
  turn.done();
  const { page, conversation, thread } = await opened(t, turn.events);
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
});

test('should take back its doubt about the session once it works again after a cut of the phone', async (t) => {
  const { page, context, dropConnections } = await opened(t, weeklyReport());
  const answer = page.getByText('All three checks passed.');
  await answer.waitFor();
  const doubt = page.getByText(fr('session.unavailable'));
  await context.setOffline(true);
  dropConnections();
  await doubt.waitFor({ timeout: 5_000 });
  const back = page.waitForEvent('websocket', { timeout: 15_000 });
  await context.setOffline(false);
  await (await back).waitForEvent('framereceived');
  await doubt.waitFor({ state: 'hidden', timeout: 5_000 });
  assert.equal(await answer.isVisible(), true);
});
