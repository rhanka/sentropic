import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ChatEvent, Fields } from '../src/ui/chat/reader.ts';
import { conversation } from './fixtures/ui/conversation.ts';
import { saveMenuTest } from './fixtures/ui/tape.ts';

const asked = saveMenuTest();
/** What the workstation tells next in the turn of the request. */
const next = (at: number, data: Fields) => ({ ...asked.at(-1)!, sequence: asked.length + at, data }) as ChatEvent;
const over = (at: number, displayId = 'save') => next(at, { state: 'approval_resolved', displayId, outcome: 'cancelled' });
const another = (at: number) => next(at, { ...asked.at(-1)!.data, displayId: 'other', target: 'reports/monthly.svg' });

for (const locale of ['fr', 'en'] as const) {
  test('a read-only card stays in the conversation across resolution, replacement and a cut in ' + locale, async t => {
    const { site, root, socket, wait, field, write, typed } = await conversation(t, { story: asked, locale });
    const chat = root.querySelector<HTMLElement>('#conversation')!;
    const card = () => chat.querySelector('.st-chatPermission');
    const instruction = locale === 'fr' ? 'Réponds sur ton poste.' : 'Answer on your workstation.';
    const request = locale === 'fr' ? 'Réponds à la demande.' : 'Answer the request.';
    write('Later');
    for (const events of [[], [over(1), another(2)]]) {
      await site.tell(events);
      await wait();
      assert.equal(chat.hidden, false);
      assert.ok(card()?.textContent?.includes(instruction));
      assert.equal(field.placeholder, request);
      assert.equal(card()?.querySelector('button'), null);
      assert.doesNotMatch(chat.textContent!, /terminal|autres choix|other choices/i);
    }
    await site.tell([over(3, 'other')]);
    await wait();
    assert.equal(card(), null);
    socket.handlers.close();
    await wait();
    assert.equal(chat.hidden, false);
    assert.equal(field.value, 'Later');
    assert.equal(root.querySelector('#terminal-panel'), null);
    assert.equal(socket.sent.some(record => record.t === 'term.ctl'), false);
    assert.deepEqual(typed(), []);
    assert.deepEqual(site.asked('answers'), []);
  });
}
