import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { Hono } from 'hono';
import { sxWireVectors, trunkRecordJcsBytes } from '#cluster-mesh/trunk';
import type { TrunkRecord } from '../../src/broker/protocol.ts';
import { mountChatRoutes } from '../../src/server/chat-routes.ts';
import { attachment, scenario, terminal } from '../fixtures/broker/scenario.ts';

// Older turns of a live conversation (`x-sx-history` and `x-sx-page`, CM-RECORDS.md), read by the page
// through `GET /history` (`src/ui/chat/history.ts`).
const origin = 'https://remote.example.test';
const [snapshot] = sxWireVectors().nodeToApp;
const flow = () => new Promise((resolve) => { setImmediate(resolve); });
const words = (turnId: string, delta: string) => ({ turnId, kind: 'content_delta', data: { delta } });
const question = (turnId: string, text: string) =>
  ({ turnId, kind: 'status', data: { status: 'user_message', metadata: { messageId: 'm-' + turnId, text } } });

type Fields = Record<string, unknown>;
const share = 'aaaaaaaaaaaaaaaaaaaaaa';
/** The row of the session, with a share revision of the shape the workstation gives. */
const row = { sid: terminal.sid, operable: true, workStatus: 'working', generation: terminal.generation, incarnation: terminal.incarnation, shareRevision: share };
interface Asked { ch: number; sid: string; producer: string; requestId: string; before: string | null }

async function conversation(t: TestContext, shared: object = row, extra: Parameters<typeof scenario>[2] = {}) {
  const s = scenario(t, undefined, extra);
  const host = s.node(), tab = await s.browser();
  let catSeq = 0;
  /** A whole list of the workstation, as it sends one after a failure too. */
  const list = (rows: object[] = [row]) => {
    const snapId = 'list-' + catSeq;
    if (rows.length) host.receive({ v: 1, ch: 1, s: 1, catSeq: ++catSeq, t: 'cat.snapshot.part', nodeId: attachment.nodeId, snapId, part: 0, rows } as TrunkRecord, 300);
    host.receive({ v: 1, ch: 1, s: 2, catSeq: ++catSeq, t: 'cat.snapshot.end', nodeId: attachment.nodeId, snapId, partCount: rows.length ? 1 : 0,
      totalRows: rows.length, truncatedRows: 0 } as TrunkRecord, 180);
  };
  const fail = () => host.receive({ v: 1, t: 'err', ch: 1, s: 3, code: 'catalogue-too-large', retryable: false } as unknown as TrunkRecord);
  list([shared]);
  await flow();
  tab.open(9);
  const ch = host.socket.last('term.open').ch;
  host.opened(ch);
  const ref = tab.socket.last('term.opened').chatViewRef;
  const owner = { ...attachment, siteSessionId: 'session', expiresAt: 60_000 };
  // Signed in, but another site session, user, tenant or mesh than the owner of the view.
  const strangers: Record<string, typeof owner> = {
    'other-session': { ...owner, siteSessionId: 'session-2' }, 'other-user': { ...owner, userId: 'user-2' },
    'other-tenant': { ...owner, tenantId: 'tenant-2' }, 'other-mesh': { ...owner, meshId: 'mesh-2' },
  };
  const app = new Hono();
  mountChatRoutes(app, {
    origin, now: s.clock.now, views: s.service.chatViews, stream: () => new Response('stream'), start: s.service.startChat,
    verifyOwnerSession: async (request) => {
      const cookie = request.headers.get('cookie') ?? '';
      return cookie === 'owner' ? owner : strangers[cookie] ?? null;
    },
    resolveChatView: s.service.resolveChatView, older: s.service.olderChat, moved: s.service.chatMoved,
  } as Parameters<typeof mountChatRoutes>[1]);
  const get = async (action: string, extra = {}, signal?: AbortSignal) => await app.request('/api/v1/chat/sessions/' + terminal.sid + '/' + action,
    { headers: { cookie: 'owner', 'X-Remote-View': ref, ...extra }, signal });
  const older = (place?: string, extra = {}, signal?: AbortSignal) => get('history' + (place === undefined ? '' : '?before=' + place), extra, signal);
  const said = async (response: Promise<Response>) => {
    const answer = await response;
    return [answer.status, ((await answer.json().catch(() => ({}))) as Fields).reason];
  };
  const feed = () => s.service.chatViews.get(s.service.resolveChatView(owner, ref)!)!;
  let cliSeq = 0;
  const live = (producer: string = snapshot.producer, source: object = snapshot) => {
    const event = { ...source, producer, cliSeq: ++cliSeq, sid: terminal.sid, ch } as typeof snapshot;
    host.receive(event, trunkRecordJcsBytes(event).length);
  };
  const asked = () => host.socket.frames.filter(({ t: type }) => String(type) === 'x-sx-history') as unknown as Asked[];
  let s2 = 100;
  /** One frame, as the workstation writes it. */
  const frame = (request: Asked, fields: Fields) => {
    const record = { v: 1, s: s2++, t: 'x-sx-page', ch, sid: terminal.sid, producer: request.producer, requestId: request.requestId, ...fields };
    host.receive(record as unknown as TrunkRecord, Buffer.byteLength(JSON.stringify(record)));
  };
  const send = (request: Asked, events: object[], before: string | null = null, partial = false) => {
    if (!events.length) return frame(request, { index: 0, last: true, partial, before });
    events.forEach((event, index) => frame(request, {
      index, last: index === events.length - 1, partial, event, ...(index === events.length - 1 ? { before } : {}),
    }));
  };
  let now = 0;
  /** The link stays, and the next live event of the conversation is applied. */
  const goesOn = async () => {
    assert.equal(host.socket.closed, undefined, 'the link of the workstation stays');
    live(snapshot.producer, { ...sxWireVectors().nodeToApp[3], payload: { turnId: 'now-' + ++now, sequence: 1, data: { delta: 'still here' } } });
    assert.deepEqual([feed().reason, feed().store.head.cliSeq], ['live', cliSeq], 'the live conversation goes on');
  };
  /** The same conversation from its snapshot, as a workstation answers a new watch. */
  const again = (channel = ch) => {
    const event = { ...snapshot, cliSeq: 1, sid: terminal.sid, ch: channel } as typeof snapshot;
    host.receive(event, trunkRecordJcsBytes(event).length);
  };
  return { ...s, host, tab, ch, ref, owner, strangers, get, older, said, feed, live, asked, frame, send, goesOn, list, fail, again };
}

async function started(t: TestContext, ...options: Parameters<typeof conversation> extends [unknown, ...infer R] ? R : never) {
  const c = await conversation(t, ...options);
  assert.equal((await c.get('bootstrap')).status, 200);
  c.live();
  return c;
}

const first = '0123456789abcdef', second = 'fedcba9876543210';
/** The status of an answer that comes at once, else 'waiting'. */
const soon = async (response: Promise<Response>) =>
  await Promise.race([response.then(({ status }) => status), new Promise((resolve) => { setTimeout(resolve, 50, 'waiting'); })]);

test('older turns come page by page, and again from the first one without a word to the workstation', async (t) => {
  const { older, asked, send, ch } = await started(t);
  const wait = older();
  await flow();
  assert.deepEqual(asked().map(({ before, producer }) => [before, producer]), [[null, snapshot.producer]]);
  assert.deepEqual(Object.keys(asked()[0]).sort(), ['before', 'ch', 'producer', 'requestId', 'sid', 't'], 'the keys the workstation reads');
  assert.deepEqual([asked()[0].ch, asked()[0].sid], [ch, terminal.sid]);
  assert.match(asked()[0].requestId, /^[A-Za-z0-9_-]{1,32}$/);
  send(asked()[0], [question('t8', 'What was sold?'), words('t8', 'Bread.')], first);
  const page = await wait;
  assert.equal(page.status, 200);
  assert.match(page.headers.get('cache-control')!, /no-store/);
  const body = await page.json();
  assert.deepEqual(body, { before: first, partial: false, events: [
    { streamId: 't8', eventType: 'status', data: { state: 'user_message', message: { id: 'm-t8', sessionId: terminal.sid, role: 'user', content: 'What was sold?' } } },
    { streamId: 't8', eventType: 'content_delta', data: { delta: 'Bread.' } },
  ] }, 'no date and no sequence: the workstation gave none');
  const next = older(first);
  await flow();
  assert.equal(asked()[1].before, first);
  assert.notEqual(asked()[1].requestId, asked()[0].requestId);
  send(asked()[1], [], second, true);
  assert.deepEqual(await (await next).json(), { events: [], before: second, partial: true }, 'an empty page can have one before it');
  const end = older(second);
  await flow();
  send(asked()[2], [words('t1', 'The first words.')], null, true);
  assert.equal((await (await end).json()).before, null);
  // The page starts again from the live conversation after each return. The workstation gives a place once.
  assert.deepEqual(await (await older()).json(), body);
  assert.equal((await (await older(first)).json()).before, second);
  assert.equal((await (await older(second)).json()).events.length, 1);
  assert.equal(asked().length, 3);
});

test('a page that comes late is kept, and a page asked twice is asked once of the workstation', async (t) => {
  const { older, said, asked, send, clock } = await started(t);
  const [one, two] = [older(), older()];
  await flow();
  assert.equal(asked().length, 1);
  clock.advance(8_000);
  assert.deepEqual([await said(one), await said(two)], [[504, 'timeout'], [504, 'timeout']]);
  send(asked()[0], [words('t8', 'Late.')], first);
  assert.equal((await (await older()).json()).before, first);
  assert.equal(asked().length, 1);
});

test('the same request is sent again after a silence, and its page starts again from its first event', async (t) => {
  const { older, said, asked, send, frame, clock } = await started(t);
  const lost = older();
  await flow();
  frame(asked()[0], { index: 0, last: false, partial: false, event: words('t8', 'Half') });
  clock.advance(8_000);
  assert.deepEqual(await said(lost), [504, 'timeout']);
  const again = older();
  await flow();
  assert.deepEqual(asked()[1], asked()[0]);
  send(asked()[1], [words('t8', 'Whole.'), words('t8', ' Page.')], null);
  assert.deepEqual((await (await again).json()).events.map(({ data }: { data: Fields }) => data.delta), ['Whole.', ' Page.']);
});

test('four calls at most wait for one place, one that stops leaves at once, and the request goes again after a silence', async (t) => {
  const { older, said, asked, send, clock } = await started(t);
  const stop = new AbortController();
  const first = older();
  await flow();
  clock.advance(5_000);
  const waiting = [older(undefined, {}, stop.signal), older(), older()];
  await flow();
  assert.equal(await soon(older()), 503, 'a fifth call is told to come back');
  stop.abort();
  assert.equal(await soon(waiting[0]), 403, 'a call that stops leaves at once');
  waiting[0] = older();
  await flow();
  assert.equal(asked().length, 1);
  clock.advance(3_000);
  assert.deepEqual(await said(first), [504, 'timeout']);
  // Others still wait, but nothing came for 8 s: the same request goes again.
  const late = older();
  await flow();
  assert.equal(asked().length, 2, 'asked again although calls wait');
  assert.deepEqual(asked()[1], asked()[0]);
  send(asked()[1], [words('t8', 'At last.')], null);
  for (const answer of [...waiting, late]) assert.equal((await answer).status, 200);
});

test('each refusal has its reason, and nothing is asked of the workstation for it', async (t) => {
  const c = await conversation(t);
  assert.deepEqual(await c.said(c.older()), [409, 'not-live'], 'before the conversation');
  await c.get('bootstrap');
  assert.deepEqual(await c.said(c.older()), [409, 'not-live'], 'before the workstation has said what it can do');
  c.live();
  for (const place of ['', 'x', first.toUpperCase(), first + '0', '../../etc']) {
    assert.deepEqual(await c.said(c.older(place)), [400, 'invalid-request'], place);
  }
  assert.deepEqual(await c.said(c.older(first)), [409, 'stale-cursor']);
  assert.deepEqual(c.asked(), []);
});

test('another conversation of the workstation ends the request and begins the past again', async (t) => {
  const { older, said, asked, send, live, get } = await started(t);
  const wait = older();
  await flow();
  live('another');
  assert.deepEqual(await said(wait), [409, 'replaced']);
  await get('bootstrap');
  send(asked()[0], [words('old', 'Not of this conversation.')], first);
  const next = older();
  await flow();
  assert.deepEqual([asked()[1].producer, asked()[1].before], ['another', null]);
  send(asked()[1], [words('new', 'Yes.')], null);
  assert.equal((await (await next).json()).events[0].streamId, 'new');
});

test('a page of a conversation that another one replaced during the wait is not given, nor kept', async (t) => {
  const { older, asked, frame, live } = await started(t);
  const wait = older();
  await flow();
  // In one batch of the link: the last frame of the page, then the snapshot of another conversation.
  frame(asked()[0], { index: 0, last: true, partial: false, before: first, event: words('t8', 'Of the first one.') });
  live('another');
  const answer = await wait;
  assert.equal(answer.status, 409);
  assert.doesNotMatch(await answer.text(), /first one/);
  void older();
  await flow();
  assert.deepEqual([asked().length, asked()[1].producer, asked()[1].before], [2, 'another', null]);
});

test('a gap of the same conversation keeps what was read', async (t) => {
  const { older, asked, send, live } = await started(t);
  const wait = older();
  await flow();
  send(asked()[0], [words('t8', 'Before the gap.')], first);
  assert.equal((await wait).status, 200);
  live(snapshot.producer, { ...snapshot, kind: 'status', payload: { turnId: 'view:gap', sequence: 1, data: { status: 'gap', metadata: { reason: 'cut', liveBoundary: 0 } } } });
  live();
  assert.equal((await (await older()).json()).events[0].data.delta, 'Before the gap.');
  assert.equal(asked().length, 1);
});

test('a terminal that loses its workstation during the wait is told replaced, not 403', async (t) => {
  const { older, said, host } = await started(t);
  const wait = older();
  await flow();
  host.drop();
  assert.deepEqual(await said(wait), [409, 'replaced']);
});

test('a page that breaks the rules is refused, and the live conversation goes on', async (t) => {
  const good = { index: 0, last: true, partial: false, before: null, event: words('t', 'x') };
  const approval = { turnId: 't', kind: 'status', data: { status: 'approval_required', metadata: { displayId: 'd', toolName: 'Bash', toolCallId: 'c',
    expiresAt: 10_000, argsDigest: 'a'.repeat(64), scope: 'file', detail: 'run', target: 'rm' } } };
  const broken: Fields[][] = [
    { ...good, index: 1 }, { ...good, last: 'yes' }, { ...good, partial: undefined }, { ...good, before: 'x' }, { ...good, before: undefined },
    { ...good, last: false }, { ...good, extra: 1 }, { index: 0, last: false, partial: false }, { ...good, event: null },
    { ...good, event: { ...words('t', 'x'), more: 1 } }, { ...good, event: { kind: 'content_delta', data: { delta: 'x' }, sequence: 1 } },
    { ...good, event: { ...words('t', 'x'), data: { delta: 1 } } }, { ...good, event: { turnId: 't', kind: 'unknown', data: {} } },
    { ...good, event: approval }, { ...good, event: { turnId: 'view:t', kind: 'status', data: snapshot.payload.data } },
    { ...good, event: words('t', 'y'.repeat(8_192)) },
  ].map((fields) => [fields]);
  // Every frame of one page says the same thing of its start.
  broken.push([{ index: 0, last: false, partial: true, event: words('t', 'x') }, { ...good, index: 1, partial: false }]);
  for (const frames of broken) {
    const { older, said, asked, frame, goesOn } = await started(t);
    const wait = older();
    await flow();
    for (const fields of frames) frame(asked()[0], fields);
    assert.deepEqual(await said(wait), [502, 'invalid-reply'], JSON.stringify(frames).slice(0, 120));
    await goesOn();
    assert.deepEqual(await said(older()), [502, 'invalid-reply'], 'the workstation gives this place once');
  }
});

test('a frame given twice changes nothing', async (t) => {
  const deltas = async (answer: Response) => ((await answer.json()) as { events?: { data: Fields }[] }).events?.map(({ data }) => data.delta);
  {
    const { older, asked, frame } = await started(t);
    const wait = older();
    await flow();
    for (const [index, delta] of [[0, 'a'], [1, 'b'], [0, 'a']] as const) frame(asked()[0], { index, last: false, partial: false, event: words('t', delta) });
    frame(asked()[0], { index: 2, last: true, partial: false, event: words('t', 'c'), before: null });
    assert.deepEqual(await deltas(await wait), ['a', 'b', 'c']);
  }
});

test('without a new request, a page does not start again, and another frame in the place of one breaks it', async (t) => {
  {
    const { older, said, asked, frame, goesOn } = await started(t);
    const wait = older();
    await flow();
    for (const [index, delta] of [[0, 'a'], [1, 'b'], [0, 'x']] as const) frame(asked()[0], { index, last: false, partial: false, event: words('t', delta) });
    frame(asked()[0], { index: 1, last: true, partial: false, event: words('t', 'y'), before: null });
    assert.deepEqual(await said(wait), [502, 'invalid-reply']);
    await goesOn();
  }
});

test('a place that was read, or the one being read, cannot come next', async (t) => {
  for (const loop of [[first], [second, first]]) {
    const { older, said, asked, send } = await started(t);
    let place: string | undefined;
    for (const [i, before] of [first, ...loop].entries()) {
      const wait = older(place);
      await flow();
      send(asked()[i], [words('t', String(i))], before);
      if (i === loop.length) assert.deepEqual(await said(wait), [502, 'invalid-reply'], JSON.stringify(loop));
      else assert.equal((await wait).status, 200);
      place = before;
    }
  }
});

test('a page has 48 events and 48 KiB at most', async (t) => {
  for (const events of [Array.from({ length: 49 }, (_, i) => words('t', String(i))), Array.from({ length: 8 }, () => words('t', 'z'.repeat(6_800)))]) {
    const { older, said, asked, send, goesOn } = await started(t);
    const wait = older();
    await flow();
    send(asked()[0], events, null);
    assert.deepEqual(await said(wait), [502, 'invalid-reply']);
    await goesOn();
  }
  const { older, asked, send } = await started(t);
  const wait = older();
  await flow();
  send(asked()[0], Array.from({ length: 48 }, (_, i) => words('t', String(i))), null);
  assert.equal((await (await wait).json()).events.length, 48, 'a whole page passes');
});

test('one view keeps 1 MiB of older turns, each page paid for before it is kept', async (t) => {
  const { older, said, asked, send } = await started(t);
  const heavy = Array.from({ length: 7 }, () => words('t', 'z'.repeat(6_800)));
  let place: string | undefined;
  let kept = 0;
  for (let i = 0; i < 40; i++) {
    const wait = older(place);
    await flow();
    assert.equal(asked().length, i + 1, `page ${i} is asked of the workstation`);
    const next = String(i).padStart(16, '0');
    send(asked()[i], heavy, next);
    const answer = await wait;
    if (answer.status === 404) {
      assert.equal((await answer.json()).reason, 'limit');
      assert.ok(i >= 21 && kept <= 1024 * 1024, `${i} pages, ${kept} bytes`);
      assert.deepEqual(await said(older(place)), [404, 'limit'], 'the page above the bound is not kept');
      assert.equal(asked().length, i + 1);
      assert.equal((await older()).status, 200, 'what was kept is still served');
      return;
    }
    assert.equal(answer.status, 200);
    kept += Buffer.byteLength(await answer.text());
    place = next;
  }
  assert.fail('no limit');
});

test('an empty page is paid for too: one view keeps 256 pages at most', async (t) => {
  const { older, said, asked, send } = await started(t);
  let place: string | undefined;
  for (let i = 0; i < 300; i++) {
    const wait = older(place);
    await flow();
    const next = (i + 1).toString(16).padStart(16, '0');
    send(asked()[i], [], next, true);
    const [status, reason] = await said(wait);
    if (status === 404) {
      assert.deepEqual([i, reason], [256, 'limit']);
      return;
    }
    assert.equal(status, 200, `page ${i}`);
    place = next;
  }
  assert.fail('no limit');
});

test('a terminal whose watch ended is given no second one, terminal only until it is opened again', async (t) => {
  // The workstation keeps one watch a channel: a second `x-sx-watch` is credit to it, and it refuses a reset.
  const { older, said, asked, send, get, list, fail, again, host, tab, feed, live } = await started(t);
  const wait = older();
  await flow();
  send(asked()[0], [words('t8', 'Read.')], first);
  assert.equal((await wait).status, 200);
  const next = older(first);
  await flow();
  // The list fails: the watch and its feed end, the terminal stays. The answer comes meanwhile.
  fail();
  assert.equal((await next).status, 403);
  send(asked()[1], [words('t7', 'In flight.')], second);
  list();
  const watches = host.socket.all('x-sx-watch').length;
  const boot = await (await get('bootstrap')).json() as Fields;
  assert.deepEqual([boot.reason, boot.mode], ['unsupported', 'terminal-only']);
  assert.equal(host.socket.all('x-sx-watch').length, watches, 'no second watch on the same channel');
  // What the single watch of the workstation still sends ends nothing, neither this terminal nor the others.
  live(snapshot.producer, sxWireVectors().nodeToApp[3]);
  assert.equal(host.socket.closed, undefined, 'the link of every terminal stays');
  assert.equal(feed().reason, 'unsupported');
  assert.deepEqual(await said(older()), [409, 'not-live']);
  assert.equal(asked().length, 2, 'nothing asked of the workstation');
  // Opened again: a fresh mapping, a fresh watch, its older turns from the live conversation.
  tab.open(10);
  const ch = host.socket.last('term.open').ch;
  host.opened(ch);
  const view = { 'X-Remote-View': tab.socket.last('term.opened').chatViewRef };
  assert.equal((await get('bootstrap', view)).status, 200);
  assert.equal(host.socket.all('x-sx-watch').length, watches + 1);
  again(ch);
  void older(undefined, view);
  await flow();
  assert.deepEqual([asked().length, asked()[2].ch, asked()[2].before], [3, ch, null]);
});

test('a conversation that ends keeps no older turn, through sweeps and late pages', async (t) => {
  for (const end of ['revoked', 'the list fails']) {
    const { older, asked, send, list, fail, service, owner, ref } = await started(t);
    const view = service.resolveChatView(owner, ref)!;
    const wait = older();
    await flow();
    send(asked()[0], [words('t8', 'Kept while live.')], first);
    assert.equal((await wait).status, 200);
    assert.ok(service.chatViews.older(view), 'kept while the conversation lives');
    const next = older(first);
    await flow();
    if (end === 'revoked') list([{ ...row, instanceStatus: 'revoked' }]);
    else fail();
    assert.equal((await next).status, 403);
    assert.equal(service.chatViews.older(view), undefined, end + ': nothing kept once it ends');
    // A late answer finds nothing to enter, sweep after sweep, while the row stays listed.
    send(asked()[1], [words('t7', 'Late.')], second);
    for (let i = 0; i < 3; i++) service.sweep();
    assert.equal(service.chatViews.older(view), undefined, end + ': after the late page and the sweeps');
  }
});

test('sixteen terminals whose list failed keep no older turn, and a seventeenth reads its own', async (t) => {
  const c = await conversation(t);
  const views = [];
  for (let i = 0; i < 16; i++) {
    c.tab.open(10 + i);
    const ch = c.host.socket.last('term.open').ch;
    c.host.opened(ch);
    const header = { 'X-Remote-View': c.tab.socket.last('term.opened').chatViewRef };
    assert.equal((await c.get('bootstrap', header)).status, 200, String(i));
    c.again(ch);
    const wait = c.older(undefined, header);
    await flow();
    const request = c.asked().at(-1)!;
    c.frame(request, { ch, index: 0, last: true, partial: false, before: null, event: words('t', 'Page ' + i) });
    assert.equal((await wait).status, 200, String(i));
    views.push(c.service.resolveChatView(c.owner, header['X-Remote-View'])!);
  }
  c.fail();
  c.list();
  c.service.sweep();
  assert.deepEqual(views.filter((view) => c.service.chatViews.older(view)), [], 'no terminal of the failed list keeps any');
  c.tab.open(30);
  const ch = c.host.socket.last('term.open').ch;
  c.host.opened(ch);
  const header = { 'X-Remote-View': c.tab.socket.last('term.opened').chatViewRef };
  assert.equal((await c.get('bootstrap', header)).status, 200);
  c.again(ch);
  const wait = c.older(undefined, header);
  await flow();
  c.frame(c.asked().at(-1)!, { ch, index: 0, last: true, partial: false, before: null, event: words('t', 'The seventeenth.') });
  assert.equal((await (await wait).json()).events[0].data.delta, 'The seventeenth.');
  assert.equal(c.host.socket.closed, undefined);
});
test('sixteen terminals told terminal only free their places once closed, and a seventeenth reads its own', async (t) => {
  const c = await conversation(t);
  const opened: { at: number; header: Record<string, string> }[] = [];
  for (let i = 0; i < 16; i++) {
    c.tab.open(10 + i);
    const ch = c.host.socket.last('term.open').ch;
    c.host.opened(ch);
    const header = { 'X-Remote-View': c.tab.socket.last('term.opened').chatViewRef };
    assert.equal((await c.get('bootstrap', header)).status, 200, String(i));
    c.again(ch);
    opened.push({ at: 10 + i, header });
  }
  // The list fails and comes back: each terminal stays, its watch is retired, its next bootstrap is terminal only.
  c.fail();
  c.list();
  await flow();
  for (const { header } of opened) {
    const boot = await (await c.get('bootstrap', header)).json() as Fields;
    assert.deepEqual([boot.reason, boot.mode], ['unsupported', 'terminal-only']);
  }
  for (const { at } of opened) c.tab.send({ t: 'term.close', ch: at, sid: terminal.sid });
  c.service.sweep();
  c.tab.open(30);
  const ch = c.host.socket.last('term.open').ch;
  c.host.opened(ch);
  const header = { 'X-Remote-View': c.tab.socket.last('term.opened').chatViewRef };
  assert.equal((await c.get('bootstrap', header)).status, 200, 'the seventeenth has a place');
  c.again(ch);
  const wait = c.older(undefined, header);
  await flow();
  c.frame(c.asked().at(-1)!, { ch, index: 0, last: true, partial: false, before: null, event: words('t', 'The seventeenth.') });
  assert.equal((await (await wait).json()).events[0].data.delta, 'The seventeenth.');
  assert.equal(c.host.socket.closed, undefined);
});

test('a terminal opened again starts its older turns from the live conversation', async (t) => {
  const { older, asked, send, get, tab, host, again } = await started(t);
  const wait = older();
  await flow();
  send(asked()[0], [words('t8', 'Of the first terminal.')], first);
  assert.equal((await wait).status, 200);
  tab.open(10);
  const ch = host.socket.last('term.open').ch;
  host.opened(ch);
  const view = { 'X-Remote-View': tab.socket.last('term.opened').chatViewRef };
  assert.equal((await get('bootstrap', view)).status, 200);
  again(ch);
  void older(undefined, view);
  await flow();
  assert.deepEqual([asked().length, asked()[1].ch, asked()[1].before], [2, ch, null]);
});

test('older turns are asked only once the opening snapshot is read', async (t) => {
  const c = await conversation(t);
  await c.get('bootstrap');
  const [, user, delta] = sxWireVectors().nodeToApp;
  const data = snapshot.payload.data as Fields;
  c.live(snapshot.producer, { ...snapshot, payload: { ...snapshot.payload, data: { ...data, metadata: { ...data.metadata as Fields, liveBoundary: 3 } } } });
  assert.equal(await soon(c.older()), 409);
  c.live(snapshot.producer, user);
  assert.deepEqual(await c.said(c.older()), [409, 'not-live']);
  c.live(snapshot.producer, delta);
  void c.older();
  await flow();
  assert.equal(c.asked().length, 1);
});

test('older turns need a share revision of the shape the workstation gives', async (t) => {
  // Also a revision that is not a string on the wire, though its string form has the shape (review r2 m4).
  for (const shareRevision of [undefined, 'r', 'a'.repeat(21) + '=', [share], { toString: () => share }]) {
    const c = await started(t, { ...row, shareRevision });
    assert.equal(await soon(c.older()), 403, JSON.stringify(shareRevision));
    assert.deepEqual(c.asked(), []);
  }
});

test('a share that its workstation revokes or excludes gives no older turn, and its conversation ends', async (t) => {
  for (const withdrawn of [{ instanceStatus: 'revoked' }, { excluded: true }]) {
    const { older, asked, send, list, get, service, owner, ref } = await started(t);
    const view = service.resolveChatView(owner, ref)!;
    const wait = older();
    await flow();
    send(asked()[0], [words('t8', 'Secret.')], first);
    assert.equal((await wait).status, 200);
    list([{ ...row, ...withdrawn }]);
    const answer = await older();
    assert.equal(answer.status, 403, JSON.stringify(withdrawn));
    assert.doesNotMatch(await answer.text(), /Secret/);
    assert.equal(service.chatViews.get(view), undefined, 'the live conversation ends');
    assert.equal((await get('bootstrap')).status, 403, 'and does not start again');
  }
});

test('a share that leaves the list or changes while its workspaces are checked gives no older turn', async (t) => {
  for (const rows of [[{ ...row, sid: 'sid-b', workspaceId: 'ws-b' }], [{ ...row, workspaceId: 'ws-b' }]]) {
    const verifyWorkspace = async ({ workspaceId }: { workspaceId: string }) =>
      workspaceId === 'ws-a' ? { workspaceId, name: 'A' } : await new Promise<null>(() => {});
    const { older, asked, send, list } = await started(t, { ...row, workspaceId: 'ws-a' }, { verifyWorkspace });
    const wait = older();
    await flow();
    send(asked()[0], [words('t8', 'Secret.')], first);
    assert.equal((await wait).status, 200);
    list(rows);
    await flow();
    const answer = await older();
    assert.equal(answer.status, 403, JSON.stringify(rows));
    assert.doesNotMatch(await answer.text(), /Secret/);
  }
});

test('a page that nobody asked for, foreign or late, changes nothing', async (t) => {
  const { asked, frame, send, goesOn, older, host, ch } = await started(t);
  const stranger = { ch, sid: terminal.sid, producer: snapshot.producer, requestId: 'nobody', before: null };
  send(stranger, [words('t', 'x')], first);
  await goesOn();
  const wait = older();
  await flow();
  const [request] = asked();
  send({ ...request, requestId: 'other' }, [words('t', 'x')], first);
  send({ ...request, producer: 'other' }, [words('t', 'x')], first);
  frame(request, { sid: 'another-session', index: 0, last: true, partial: false, before: null, event: words('t', 'x') });
  assert.equal(host.socket.closed, undefined);
  send(request, [words('t', 'Right.')], null);
  assert.equal((await (await wait).json()).events[0].data.delta, 'Right.');
  send(request, [words('t', 'Twice.')], null);
  await goesOn();
});

test('nobody else reads them, and a share that ends during the wait ends the answer', async (t) => {
  const { older, asked, send, service } = await started(t);
  for (const [extra, status] of [[{ cookie: '' }, 401], [{ cookie: 'other' }, 401], [{ origin: 'https://other.invalid' }, 403],
    [{ 'Sec-Fetch-Site': 'cross-site' }, 403], [{ 'X-Remote-View': 'stale' }, 403]] as const) {
    assert.equal((await older(undefined, extra)).status, status);
  }
  assert.deepEqual(asked(), []);
  const wait = older();
  await flow();
  assert.equal(asked().length, 1);
  service.revokeShare(terminal.sid);
  send(asked()[0], [words('t', 'secret')], null);
  const answer = await wait;
  assert.equal(answer.status, 403);
  assert.doesNotMatch(await answer.text(), /secret/);
});

test('older turns never move the live conversation, its journal or its credit', async (t) => {
  const { older, asked, send, host, feed, get } = await started(t);
  const before = [feed().store.head, feed().store.entries(0).length, host.socket.all('x-sx-watch').length];
  const wait = older();
  await flow();
  send(asked()[0], [question('t8', 'Old?'), words('t8', 'Old.')], first);
  assert.equal((await wait).status, 200);
  assert.deepEqual([feed().store.head, feed().store.entries(0).length, host.socket.all('x-sx-watch').length], before);
  assert.doesNotMatch(JSON.stringify(await (await get('bootstrap')).json()), /Old/);
});

test('only the owner of the view reads its older turns, awaited or kept', async (t) => {
  const { older, asked, send, strangers } = await started(t);
  const wait = older();
  await flow();
  for (const cookie of Object.keys(strangers)) assert.equal((await older(undefined, { cookie })).status, 403, cookie + ', awaited');
  send(asked()[0], [words('t8', 'Mine.')], first);
  assert.equal((await wait).status, 200);
  for (const cookie of Object.keys(strangers)) {
    const answer = await older(undefined, { cookie });
    assert.equal(answer.status, 403, cookie + ', kept');
    assert.doesNotMatch(await answer.text(), /Mine/);
  }
  assert.equal(asked().length, 1);
});

test('a workstation that shares no conversation is asked for no older turn', async (t) => {
  const c = await conversation(t);
  assert.equal((await c.get('bootstrap')).status, 200);
  // The watch finds no conversation: the terminal goes on alone.
  c.clock.advance(2_000);
  assert.deepEqual(await c.said(c.older()), [409, 'not-live']);
  assert.deepEqual(c.asked(), []);
  assert.equal(c.host.socket.closed, undefined);
});

test('a frame given again is judged as any frame first: one with a place or a field more breaks the page', async (t) => {
  const once = { index: 0, last: false, partial: false, event: words('t', 'a') };
  for (const again of [{ ...once, before: null }, { ...once, extra: 1 }, { ...once, before: first }]) {
    const { older, said, asked, frame, goesOn } = await started(t);
    const wait = older();
    await flow();
    frame(asked()[0], once);
    frame(asked()[0], again);
    frame(asked()[0], { index: 1, last: true, partial: false, event: words('t', 'b'), before: null });
    assert.deepEqual(await said(wait), [502, 'invalid-reply'], JSON.stringify(again));
    await goesOn();
  }
  // The same frame many times is paid for once: a page of 48 KiB at most still fits.
  const { older, asked, frame } = await started(t);
  const wait = older();
  await flow();
  const big = { index: 0, last: false, partial: false, event: words('t', 'z'.repeat(6_800)) };
  for (let i = 0; i < 10; i++) frame(asked()[0], big);
  frame(asked()[0], { index: 1, last: true, partial: false, event: words('t', 'end'), before: null });
  assert.equal((await wait).status, 200);
});

test('a share revoked just before its workstation goes is a right that ended, not a terminal that moved', async (t) => {
  for (const withdrawn of [{ instanceStatus: 'revoked' }, { excluded: true }]) {
    const { older, said, asked, list, host } = await started(t);
    const wait = older();
    await flow();
    assert.equal(asked().length, 1);
    list([{ ...row, ...withdrawn }]);
    host.drop();
    assert.deepEqual(await said(wait), [403, undefined], JSON.stringify(withdrawn));
  }
});
