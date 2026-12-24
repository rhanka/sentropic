// A real conversation read on a phone, with one finger: each test starts from what a person could not do
// on the page of a real trial. 412 px wide, on the page as it is built and served.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { Page } from 'playwright';
import type { ChatEvent } from '../../src/ui/chat/reader.ts';
import { messages } from '../../src/ui/i18n/messages.ts';
import type { MessageKey } from '../../src/ui/i18n/messages.ts';
import { PHONE, liveBrowser } from '../fixtures/live/chromium.ts';
import { workstation } from '../fixtures/live/peers.ts';
import { weeklyReport } from '../fixtures/ui/tape.ts';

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
