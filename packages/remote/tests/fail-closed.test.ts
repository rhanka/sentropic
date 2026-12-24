import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { Hono } from 'hono';
import { sxWireVectors, trunkRecordJcsBytes } from '#cluster-mesh/trunk';
import type { CatalogueRow } from '../src/catalogue/read-model.ts';
import type { TrunkRecord } from '../src/broker/protocol.ts';
import { mountChatRoutes } from '../src/server/chat-routes.ts';
import { attachment, scenario, terminal } from './fixtures/broker/scenario.ts';

// One rule for what is said or read of a share beyond its row (review r3 of #1348): after a withdrawal, a redial, a
// new watch or a change of rights, no summary, no older turn and no size until the list of the current link and
// watch is checked for the current revision of the share. Each case is an event in a state, and what comes out.
const origin = 'https://remote.example.test';
const [snapshot] = sxWireVectors().nodeToApp;
const flow = () => new Promise((resolve) => { setImmediate(resolve); });
const first = 'aaaaaaaaaaaaaaaaaaaaaa', second = 'bbbbbbbbbbbbbbbbbbbbbb';
/** Where the next older page starts, after the first one. */
const place = '0123456789abcdef';
/** The status of an answer that comes at once, else 'waiting'. */
const settled = async (response: Promise<Response>) =>
  await Promise.race([response.then(({ status }) => status), new Promise((resolve) => { setTimeout(resolve, 50, 'waiting'); })]);
const row = (fields: object = {}) => ({ sid: terminal.sid, operable: true, workStatus: 'working', generation: terminal.generation,
  incarnation: terminal.incarnation, shareRevision: first, workspaceId: 'ws-a', ...fields }) as CatalogueRow;
// The session is the 18th row in sid order, in the second part of a list: the part that waits on the second page.
const rows = (session: CatalogueRow | null = row(), extra: CatalogueRow[] = []) =>
  [...Array.from({ length: 17 }, (_, i) => row({ sid: 'other-' + String(i).padStart(2, '0') })), ...session ? [session] : [], ...extra];
type Shown = CatalogueRow & { summary?: { lastLine: string } };
type Frames = readonly { t: string; ch?: number }[];
type Check = 'approve' | 'refuse' | 'wait';

async function world(t: TestContext, checked: boolean) {
  let check: Check = 'approve';
  const waiting: ((approved: boolean) => void)[] = [];
  const verifyWorkspace = async ({ workspaceId }: { workspaceId: string }) => {
    if (check === 'wait') return await new Promise<{ workspaceId: string; name: string } | null>((resolve) => {
      waiting.push((approved) => resolve(approved ? { workspaceId, name: 'A' } : null));
    });
    return check === 'approve' ? { workspaceId, name: 'A' } : null;
  };
  const s = scenario(t, undefined, checked ? { verifyWorkspace } : {});
  let host = s.node();
  let catSeq = 0;
  /** A whole list, 16 rows a part, as the workstation sends it. */
  const list = (wanted: CatalogueRow[] = rows()) => {
    const snapId = 'list-' + (catSeq + 1);
    const parts = Array.from({ length: Math.ceil(wanted.length / 16) }, (_, part) => wanted.slice(part * 16, part * 16 + 16));
    parts.forEach((part, index) => host.receive({ v: 1, ch: 1, s: 1, catSeq: ++catSeq, t: 'cat.snapshot.part', nodeId: attachment.nodeId,
      snapId, part: index, rows: part } as TrunkRecord, 300));
    host.receive({ v: 1, ch: 1, s: 2, catSeq: ++catSeq, t: 'cat.snapshot.end', nodeId: attachment.nodeId, snapId, partCount: parts.length,
      totalRows: wanted.length, truncatedRows: 0 } as TrunkRecord, 180);
  };
  const say = (lastLine: string, shareRevision = first) => host.receive({ t: 'x-sx-summary', ch: 0, v: 1, s: 34, sid: terminal.sid,
    shareRevision, name: 'Release checks', state: 'waiting', lastLine } as unknown as TrunkRecord);
  type Page = Awaited<ReturnType<typeof s.browser>>;
  /** Room on the list for `records` more records than the page read, within the window of a page; again and again by default. */
  const room = (page: Page, records?: number) => {
    for (let i = 0; i < (records === undefined ? 8 : 1); i++) {
      const seen = page.socket.frames.filter(({ ch }) => ch === 1);
      const bytes = seen.reduce((sum, frame) => sum + Buffer.byteLength(JSON.stringify(frame)), 0);
      page.send({ t: 'credit', ch: 1, receivedThroughSeq: seen.length, receivedThroughBytes: bytes, sendLimitSeq: seen.length + (records ?? 8),
        sendLimitBytes: bytes + 131_072 });
    }
  };
  const owner = { ...attachment, siteSessionId: 'session', expiresAt: 600_000 };
  const app = new Hono();
  mountChatRoutes(app, {
    origin, now: s.clock.now, views: s.service.chatViews, stream: () => new Response('stream'), start: s.service.startChat,
    verifyOwnerSession: async () => owner, resolveChatView: s.service.resolveChatView, older: s.service.olderChat, moved: s.service.chatMoved,
  } as Parameters<typeof mountChatRoutes>[1]);
  const get = async (action: string, ref: string) => await app.request('/api/v1/chat/sessions/' + terminal.sid + '/' + action,
    { headers: { cookie: 'owner', 'X-Remote-View': ref } });
  const asked = () => host.socket.frames.filter(({ t: type }) => String(type) === 'x-sx-history') as unknown as
    { ch: number; producer: string; requestId: string }[];
  /** The page opens the session on its channel `at`; its conversation starts and its first older page is read. */
  const open = async (page: Page, at: number) => {
    page.open(at);
    const ch = host.socket.last('term.open').ch;
    host.opened(ch);
    const ref = page.socket.frames.filter((frame) => frame.t === 'term.opened' && frame.ch === at).at(-1)!.chatViewRef as string;
    const terminalOf = { page, at, ch, ref, booted: 0 };
    terminalOf.booted = (await get('bootstrap', ref)).status;
    if (terminalOf.booted !== 200) return terminalOf;
    const event = { ...snapshot, cliSeq: 1, sid: terminal.sid, ch } as typeof snapshot;
    host.receive(event, trunkRecordJcsBytes(event).length);
    const wait = get('history', ref);
    await flow();
    const request = asked().at(-1)!;
    host.receive({ v: 1, s: 100, t: 'x-sx-page', ch, sid: terminal.sid, producer: request.producer, requestId: request.requestId,
      index: 0, last: true, partial: false, before: place, event: { turnId: 't1', kind: 'content_delta', data: { delta: 'Older words.' } } } as unknown as TrunkRecord,
    1_000);
    assert.equal((await wait).status, 200, 'the first older page is read');
    return terminalOf;
  };
  const tab = await s.browser(), other = await s.browser();
  room(tab);
  list();
  await flow();
  return {
    s, tab, other, list, say, room, open, get,
    /** The next older page, asked of the workstation, which does not answer it. */
    async pending(ref: string) {
      const answer = get('history?before=' + place, ref);
      await flow();
      return { answer };
    },
    get host() { return host; },
    redial() { host.drop(); host = s.node(); catSeq = 0; },
    set check(value: Check) { check = value; },
    /** The checks that wait answer, and the next ones at once in the same way. */
    async answer(approved: boolean) {
      check = approved ? 'approve' : 'refuse';
      for (const resolve of waiting.splice(0)) resolve(approved);
      await flow();
      await flow();
    },
    /** The summaries of the session in the parts that `page` read after `from` frames. */
    told(page: Page, from = 0) {
      return (page.socket.frames.slice(from) as Frames).filter(({ t: type }) => type === 'cat.snapshot.part')
        .flatMap((part) => (part as unknown as { rows: Shown[] }).rows).filter(({ sid, summary }) => sid === terminal.sid && summary)
        .map(({ summary }) => summary!.lastLine);
    },
    /** The ends that `page` read after `from` frames, online with at least one row. */
    online(page: Page, from = 0) {
      return (page.socket.frames.slice(from) as Frames).filter((frame) => frame.t === 'cat.snapshot.end')
        .filter((end) => !(end as { offline?: boolean }).offline && Number((end as { totalRows?: number }).totalRows) > 0).length;
    },
    /** A size that the workstation says on the channel `ch`: is it relayed to `page` on its channel `at`? */
    size(page: Page, ch: number, at: number) {
      const before = page.socket.frames.filter((frame) => frame.t === 'x-term-size' && frame.ch === at).length;
      host.receive({ t: 'x-term-size', ch, sid: terminal.sid, incarnation: terminal.incarnation, size: { cols: 110, rows: 40 } } as unknown as TrunkRecord);
      return page.socket.frames.filter((frame) => frame.t === 'x-term-size' && frame.ch === at).length > before;
    },
  };
}
type World = Awaited<ReturnType<typeof world>>;

/** What comes out of a case: summaries said beside the list, the older page read again, a size relayed, a list online. */
interface Out { said: readonly string[]; older?: number; pending?: unknown; size?: boolean; online?: boolean }

// Event × state → output. `older` is the status of the older page read again, or of the bootstrap of a terminal
// opened again after the event; `pending` that of the next older page, asked before the event; `size` is a size
// said after the event; `online` is an online list of the session.
const table: { event: string; state: string; checked: boolean; run(w: World): Promise<Out> }[] = [
  ...(['wait', 'refuse', 'approve'] as const).map((answer) => ({
    event: 'the watch of the list starts again on the same link', state: 'its check ' + answer + 's', checked: true,
    async run(w: World): Promise<Out> {
      w.say('Said on the first watch.');
      w.s.clock.advance(0);
      w.room(w.tab);
      assert.deepEqual(w.told(w.tab), ['Said on the first watch.'], 'the first watch is checked');
      w.tab.drop();
      w.other.drop();
      assert.equal(w.host.socket.last('watch.stop').t, 'watch.stop');
      const page = await w.s.browser();
      w.room(page);
      w.check = answer === 'approve' ? 'approve' : 'wait';
      w.list();
      w.say('Said on the next watch.');
      w.s.clock.advance(1_000);
      w.room(page);
      if (answer === 'refuse') await w.answer(false);
      await flow();
      w.room(page);
      return { said: w.told(page), online: w.online(page) > 0 };
    },
  })),
  ...(['nothing', 'refuse', 'approve'] as const).map((next) => ({
    event: 'the watch of the list starts again on the same link',
    state: 'a check of the previous watch answers late, ' + (next === 'nothing' ? 'before the next list' : 'then the next check ' + next + 's'),
    checked: true,
    async run(w: World): Promise<Out> {
      // A list of the first watch waits for its check; the watch stops and starts again before the workstation sends its list.
      w.check = 'wait';
      w.list();
      w.tab.drop();
      w.other.drop();
      const page = await w.s.browser();
      w.room(page);
      await w.answer(true);
      w.say('Said on the next watch.');
      w.s.clock.advance(1_000);
      w.room(page);
      if (next !== 'nothing') {
        w.check = 'wait';
        w.list();
        w.s.clock.advance(1_000);
        w.room(page);
        await w.answer(next === 'approve');
        w.room(page);
      }
      return { said: w.told(page), online: w.online(page) > 0 };
    },
  })),
  ...(['wait', 'refuse', 'approve'] as const).map((answer) => ({
    event: 'the link comes back', state: 'its check ' + answer + 's', checked: true,
    async run(w: World): Promise<Out> {
      const opened = await w.open(w.tab, 9);
      w.say('Said on the first link.');
      w.s.clock.advance(0);
      w.room(w.tab);
      const from = w.tab.socket.frames.length;
      w.check = 'wait';
      w.redial();
      // The terminal opens again on the new link at once; the list of the workstation, and a summary, come before its check.
      const ch = w.host.socket.last('term.open').ch;
      w.host.opened(ch);
      const ref = w.tab.socket.last('term.opened').chatViewRef as string;
      w.list();
      w.say('Said on the next link.');
      w.s.clock.advance(1_000);
      w.room(w.tab);
      if (answer !== 'wait') await w.answer(answer === 'approve');
      w.room(w.tab);
      assert.notEqual(ref, opened.ref);
      return { said: w.told(w.tab, from), older: (await w.get('bootstrap', ref)).status, size: w.size(w.tab, ch, 9), online: w.online(w.tab, from) > 0 };
    },
  })),
  ...(['err excluded', 'term.closed opt-out', 'term.closed opt-out of another session'] as const).map((withdrawal) => ({
    event: 'the workstation withdraws a share after the site closed its terminal', state: withdrawal, checked: false,
    async run(w: World): Promise<Out> {
      const closed = await w.open(w.tab, 9);
      const kept = await w.open(w.other, 9);
      w.say('Said before.');
      w.s.clock.advance(1_000);
      w.room(w.tab);
      // The second page reads the first part of its list; the part of the session waits.
      w.room(w.other, 1);
      const from = w.other.socket.frames.length;
      const pending = await w.pending(kept.ref);
      w.tab.send({ t: 'term.close', ch: 9, sid: terminal.sid });
      w.host.receive((withdrawal === 'err excluded' ? { v: 1, t: 'err', ch: closed.ch, s: 40, code: 'excluded', retryable: false }
        : { v: 1, t: 'term.closed', ch: closed.ch, s: 40, sid: withdrawal === 'term.closed opt-out' ? terminal.sid : 'sid-z', reason: 'opt-out' }) as unknown as TrunkRecord);
      w.s.clock.advance(1_000);
      for (let i = 0; i < 4; i++) w.room(w.other, 8);
      assert.equal(w.host.socket.closed, undefined, 'the link of every session stays');
      return { said: w.told(w.other, from), older: (await w.get('history', kept.ref)).status, pending: await settled(pending.answer),
        size: w.size(w.other, kept.ch, 9) };
    },
  })),
  {
    event: 'the workstation says that a revision is not the share\'s any more', state: 'on another channel of the share', checked: false,
    async run(w: World): Promise<Out> {
      const stale = await w.open(w.tab, 9);
      const kept = await w.open(w.other, 9);
      w.say('Said before.');
      w.s.clock.advance(1_000);
      w.room(w.tab);
      w.room(w.other, 1);
      const from = w.other.socket.frames.length;
      const pending = await w.pending(kept.ref);
      w.host.receive({ v: 1, t: 'err', ch: stale.ch, s: 40, code: 'stale-share-revision', retryable: false } as unknown as TrunkRecord);
      w.s.clock.advance(1_000);
      for (let i = 0; i < 4; i++) w.room(w.other, 8);
      return { said: w.told(w.other, from), older: (await w.get('history', kept.ref)).status, pending: await settled(pending.answer),
        size: w.size(w.other, kept.ch, 9) };
    },
  },
  {
    event: 'the workstation says that a revision is not the share\'s any more', state: 'then lists its new revision', checked: false,
    async run(w: World): Promise<Out> {
      const stale = await w.open(w.tab, 9);
      w.host.receive({ v: 1, t: 'err', ch: stale.ch, s: 40, code: 'stale-share-revision', retryable: false } as unknown as TrunkRecord);
      w.list(rows(row({ shareRevision: second })));
      const renewed = await w.open(w.tab, 10);
      const from = w.tab.socket.frames.length;
      w.say('Said of the new revision.', second);
      w.s.clock.advance(1_000);
      w.room(w.tab);
      return { said: w.told(w.tab, from), older: renewed.booted, size: w.size(w.tab, renewed.ch, 10) };
    },
  },
  ...(['wait', 'approve'] as const).map((answer) => ({
    event: 'a share leaves the list and comes back under the same revision', state: 'their checks ' + answer, checked: true,
    async run(w: World): Promise<Out> {
      const opened = await w.open(w.tab, 9);
      w.say('Said before it left.');
      w.s.clock.advance(1_000);
      w.room(w.tab);
      w.room(w.other, 1);
      const [tab, other] = [w.tab.socket.frames.length, w.other.socket.frames.length];
      // Both lists name a workspace whose check waits: the one without the share never commits.
      w.check = 'wait';
      w.list(rows(null, [row({ sid: 'zz-new', workspaceId: 'ws-b' })]));
      w.list(rows(row(), [row({ sid: 'zz-new', workspaceId: 'ws-b' })]));
      w.s.clock.advance(1_000);
      for (let i = 0; i < 4; i++) w.room(w.other, 8);
      if (answer === 'approve') await w.answer(true);
      w.s.clock.advance(1_000);
      w.room(w.tab);
      for (let i = 0; i < 4; i++) w.room(w.other, 8);
      return { said: [...w.told(w.tab, tab), ...w.told(w.other, other)], older: (await w.get('history', opened.ref)).status };
    },
  })),
];

const expected: Record<string, Out> = {
  'the watch of the list starts again on the same link × its check waits': { said: [], online: false },
  'the watch of the list starts again on the same link × its check refuses': { said: [], online: false },
  'the watch of the list starts again on the same link × its check approves': { said: ['Said on the next watch.'], online: true },
  'the watch of the list starts again on the same link × a check of the previous watch answers late, before the next list': { said: [], online: false },
  'the watch of the list starts again on the same link × a check of the previous watch answers late, then the next check refuses':
    { said: [], online: false },
  'the watch of the list starts again on the same link × a check of the previous watch answers late, then the next check approves':
    { said: ['Said on the next watch.'], online: true },
  'the link comes back × its check waits': { said: [], older: 403, size: false, online: false },
  'the link comes back × its check refuses': { said: [], older: 403, size: false, online: false },
  'the link comes back × its check approves': { said: ['Said on the next link.'], older: 200, size: true, online: true },
  'the workstation withdraws a share after the site closed its terminal × err excluded': { said: [], older: 403, pending: 403, size: false },
  'the workstation withdraws a share after the site closed its terminal × term.closed opt-out': { said: [], older: 403, pending: 403, size: false },
  'the workstation withdraws a share after the site closed its terminal × term.closed opt-out of another session':
    { said: ['Said before.'], older: 200, pending: 'waiting', size: true },
  'the workstation says that a revision is not the share\'s any more × on another channel of the share':
    { said: [], older: 403, pending: 403, size: false },
  'the workstation says that a revision is not the share\'s any more × then lists its new revision':
    { said: ['Said of the new revision.'], older: 200, size: true },
  'a share leaves the list and comes back under the same revision × their checks wait': { said: [], older: 403 },
  // Checked again, the share may be read, but the conversation of the old view ended with its departure: nothing is served.
  'a share leaves the list and comes back under the same revision × their checks approve': { said: [], older: 409 },
};

test('nothing beyond its row is said or read of a share until the list of the current link and watch is checked for its revision', async (t) => {
  const got: Record<string, Out> = {};
  for (const { event, state, checked, run } of table) {
    const w = await world(t, checked);
    got[event + ' × ' + state] = await run(w);
  }
  assert.deepEqual(got, expected);
});
