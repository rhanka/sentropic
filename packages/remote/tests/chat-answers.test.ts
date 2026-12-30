import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { Hono } from 'hono';
import { trunkRecordJcsBytes } from '#cluster-mesh/trunk';
import { BrokerAudit } from '../src/audit/broker.ts';
import type { BrokerReceipt } from '../src/audit/broker.ts';
import { RemoteBroker } from '../src/broker/broker.ts';
import type { ChatView } from '../src/broker/broker.ts';
import type { BrowserFrame, BrowserSession, TrunkFrame } from '../src/broker/protocol.ts';
import { InMemoryControlStateStore } from '../src/server/control-state-store.ts';
import { createStepUpGate } from '../src/server/step-up.ts';
import { mountChatCommands } from '../src/server/chat-command-routes.ts';
import { mountChatFiles } from '../src/server/chat-file-routes.ts';
import { mountChatRoutes } from '../src/server/chat-routes.ts';
import { chatStream } from '../src/server/chat-stream.ts';
import { createCommands } from '../src/chat/commands.ts';
import { CursorSeal } from '../src/chat/cursor.ts';
import { deliveries } from '../src/chat/delivery.ts';
import { ChatFeed } from '../src/chat/feed.ts';
import { VolatileJournal } from '../src/chat/journal.ts';
import { VolatileCommands } from '../src/chat/reservations.ts';
import { ChatViews } from '../src/chat/views.ts';
import { settle } from './fixtures/broker/controlled-pages.ts';
import { Clock } from './fixtures/broker/scenario.ts';

// The messages that the workstation, the site and the page agree on. No lane changes them alone.
const file = readFileSync(new URL('./fixtures/ANSWER-EXAMPLES.json', import.meta.url));
assert.equal(createHash('sha256').update(file).digest('hex'), 'f6f1277b31662d693d532c8fadcbf925c7c71a0910d6860c9a48df62c3a44358');
const examples = JSON.parse(String(file));
const { about, cards, capabilities } = examples;
const sid: string = about.sid;
const epoch: number = about.epoch;
const origin = 'https://remote.answers.test';
const answersPath = `/api/v1/chat/sessions/${sid}/answers`;
const messagesPath = `/api/v1/chat/sessions/${sid}/messages`;
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
/** 24 random bytes of the site, in base64url. */
const handleShape = /^[A-Za-z0-9_-]{32}$/;
const clone = <T>(value: T): T => structuredClone(value);
const yes = examples.answers[0];
const no = examples.answers[1];

/** A card of the examples whose request names other values. */
function cardWith(card: any, metadata: object) {
  const changed = clone(card);
  Object.assign(changed.record.payload.data.metadata, metadata);
  return changed;
}

// The same native request has a different display, turn and journal producer in each watch.
const peerProducer = '1928374655abcdef';
const peerDisplay = 'ask:1798135200000:9101';
function peerBash() {
  const peer = cardWith(cards.bash, { displayId: peerDisplay, toolCallId: peerDisplay });
  for (const record of [peer.started, peer.record]) {
    record.producer = peerProducer;
    record.payload.turnId = peerDisplay;
  }
  return peer;
}
/** The capability snapshot of the examples with other values. */
function capabilitiesWith(metadata: object, turnId = capabilities.on.record.payload.turnId) {
  const changed = clone(capabilities.on.record);
  changed.payload.turnId = turnId;
  Object.assign(changed.payload.data.metadata, metadata);
  return changed;
}
/** The example with the handle that this site gave. */
function withHandle(value: any, approvalId: string): any {
  if (Array.isArray(value)) return value.map(item => withHandle(item, approvalId));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) =>
    [key, key === 'approvalId' ? approvalId : withHandle(item, approvalId)]));
}
const pageOf = (event: any) => ({ event: event.eventType, data: { streamId: event.streamId, sequence: event.sequence, data: event.data } });
/** What the site sends, without the channel and hop sequence that the link gives it. */
const recordOf = ({ v, s, ch, ...rest }: any) => rest;
const tick = () => new Promise(resolve => setImmediate(resolve));
const replyOf = async (response: Response) => [response.status, await response.json()];

/**
 * A real broker behind the real HTTP routes, with signed-in phones and a workstation link.
 * The sign-in ends one lease transmission margin after the answer deadline in the examples.
 */
function site(t: TestContext) {
  const clock = new Clock();
  clock.advance(cards.bash.ask.since);
  const stepUpGate = createStepUpGate({
    clock,
    proofSource: { readProof: async () => null },
    jtiStore: { consumeOnce: async () => false, isReady: () => true },
  });
  const controlState = new InMemoryControlStateStore({ now: () => clock.now() });
  const rows: BrokerReceipt[] = [];
  const logs: BrokerReceipt[] = [];
  const state = { auditing: 'ok' as 'ok' | 'throw', hold: undefined as Promise<void> | undefined,
    inputHold: undefined as Promise<void> | undefined };
  const answerIntent = Promise.withResolvers<void>();
  const inputIntent = Promise.withResolvers<void>();
  const audit = new BrokerAudit({
    log: row => logs.push(row), metric: () => {},
    audit: {
      isReady: () => state.auditing === 'ok',
      async append(row) {
        if (state.auditing === 'throw') throw new Error('audit storage is gone');
        if (row.event === 'sx-permission-intent' && state.hold) {
          answerIntent.resolve();
          await state.hold;
        }
        if (row.event === 'sx-input-intent' && state.inputHold) {
          inputIntent.resolve();
          await state.inputHold;
        }
        rows.push(row);
      },
    },
  });
  const broker = new RemoteBroker(clock, audit, {
    stepUpGate, durableAudit: true, termInBatchMs: 0, auditTimeoutMs: 2_000, controlState,
  });
  const frames: TrunkFrame[] = [];
  const attachment = { meshId: 'mesh', tenantId: 'tenant', userId: 'owner', enrolmentRef: 'desk', nodeId: 'ws-1' };
  const trunk = broker.connectTrunk(attachment, {
    write: frame => { frames.push(frame); return true; }, flush: () => Promise.resolve(), close: () => {},
  }, () => controlState.isOperational())!;
  // The workstation lists its session once a page of the owner watches the catalogue.
  let listed = false;
  function list() {
    if (listed) return;
    listed = true;
    for (const record of [{
      v: 1, s: 1, t: 'cat.snapshot.part', ch: 1, catSeq: 1, nodeId: 'ws-1', snapId: 's1', part: 0,
      rows: [{
        sid, name: 'main', workspaceLabel: 'repo', cliHost: 'claude', workStatus: 'idle', terminalHost: 'h2a',
        updatedAt: new Date(clock.now()).toISOString(), operable: true, generation: 1, incarnation: 'inc-1',
      }],
    }, {
      v: 1, s: 2, t: 'cat.snapshot.end', ch: 1, catSeq: 2, nodeId: 'ws-1', snapId: 's1',
      partCount: 1, totalRows: 1, truncatedRows: 0,
    }] as const) trunk.receive(record, trunkRecordJcsBytes(record).length);
  }

  const app = new Hono();
  const views = new ChatViews();
  const store = new VolatileCommands();
  const sessions = new Map<string, BrowserSession>();
  const feeds = new Map<string, ChatFeed>();
  const common = {
    views, origin, resolveChatView: broker.resolveChatView.bind(broker),
    verifyOwnerSession: async (request: Request) => sessions.get(request.headers.get('cookie') ?? '') ?? null,
  };
  mountChatRoutes(app, {
    ...common, now: clock.now, stream: reader => chatStream(reader, clock),
    receipts: view => store.receipts(view, clock.now()),
    // As the composition root starts a view (server/remote.ts).
    start(session, view, feed) {
      feeds.set(view.chatViewRef, feed);
      feed.controllerEpoch = () => broker.chatControllerEpoch(view);
      feed.claimed = (told, now, dispatchedOnly) => store.claimed(view, told, now, dispatchedOnly);
      feed.retired = (messageId, displayId, requestIds) => store.retire(view, messageId, displayId, requestIds);
      feed.told = change => store.tell(view, change);
      store.attach(view, feed);
      const { producer, cliSeq } = feed.store.head;
      return broker.watchChat(view, {
        authorized: () => !feed.closed && broker.resolveChatView(session, view.chatViewRef, view.sid) === view,
        onEvent: event => feed.accept(event, clock.now()),
        onOptions: offer => feed.setOptions(offer),
        onClose: reason => reason === 'parked' ? views.park(view, clock.now()) : views.remove(view),
        onUnavailable: () => feed.unavailable('unsupported'),
      }, producer ? { producer, afterCliSeq: cliSeq } : undefined);
    },
  });
  mountChatCommands(app, { ...common, submit: createCommands(clock, store, broker, deliveries(clock, store)) });
  mountChatFiles(app, { ...common, upload: broker.uploadChatFile.bind(broker) });
  t.after(() => broker.killAll());

  /** One phone of the owner: its own site session, connection, channel and view. */
  function phone(cookie = 'owner-a') {
    const session: BrowserSession = {
      siteSessionId: 'site-' + cookie, expiresAt: about.grantExpiresAtMs + 2_000,
      meshId: 'mesh', tenantId: 'tenant', userId: 'owner', loginJti: randomUUID(),
      passkeyVerified: true,
    };
    sessions.set(cookie, session);
    const seen: BrowserFrame[] = [];
    const socket = { write: (frame: BrowserFrame) => { seen.push(frame); return true; }, flush: () => Promise.resolve(), close: () => {} };
    let conn = broker.connectBrowser(session, socket)!;
    list();
    conn.receive({ t: 'term.open', ch: 2, sid, nodeId: 'ws-1', mode: 'observe', afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24 });
    let ch = 0;
    let ref = '';
    /** The workstation opens the terminal that the site asked for: this phone gets a new view. */
    function opened(held?: number) {
      const open = frames.findLast(frame => frame.t === 'term.open');
      assert.ok(open, 'the site asks the workstation for the terminal');
      ch = open.ch;
      trunk.receive({
        t: 'term.opened', ch, sid, generation: 1, incarnation: 'inc-1', status: 'running', latestSeq: 0, gap: false,
        modePrefix: '', controllerEpoch: held ?? 0, holderKind: held === undefined ? 'none' : 'remote', size: { cols: 80, rows: 24 },
      });
      ref = String(seen.findLast(frame => frame.t === 'term.opened')!.chatViewRef);
    }
    opened();
    let hop = 0;
    let cliSeq = 0;
    /** The last position this page applied: it presents it when it comes back. */
    let cursor: string | undefined;
    const headers = (): Record<string, string> => ({
      origin, cookie, 'X-Remote-View': ref, 'X-Remote-Epoch': String(epoch),
      'X-Remote-Revision': String(about.revision), 'X-Remote-Server-Tool-Approval': '1',
    });
    return {
      session,
      get ch() { return ch; },
      get ref() { return ref; },
      /** The phone loses its socket: its terminal and its view are parked for 30 s. */
      drop() { conn.disconnect(); },
      /** The same phone dials again and takes its terminal back, without control, then asks for its view. */
      back(held = epoch) {
        conn = broker.connectBrowser(session, socket, conn.connectionId)!;
        assert.ok(conn);
        conn.receive({ t: 'resume', ch: 2, nodeId: 'ws-1', sid, generation: 1, incarnation: 'inc-1', epoch: held,
          lastAckedInSeq: 0, afterSeq: null, receivedSegBytes: 0 } as any);
        opened(held);
        trunk.receive({ t: 'term.in.synced', ch, sid, epoch: held, syncedThroughInSeq: 0, evicted: false } as any);
      },
      /** The workstation tells the conversation again from its start, as to a view without a cursor. */
      again() { cliSeq = 0; },
      /** The signed-in phone acquires control when the workstation grants `granted`. */
      async take(granted = epoch) {
        const from = frames.length;
        conn.receive({ t: 'term.ctl', ch: 2, sid, generation: 1, incarnation: 'inc-1', action: 'acquire' });
        await settle();
        assert.equal(frames.slice(from).filter(frame =>
          frame.t === 'term.ctl' && frame.action === 'acquire' && frame.ch === ch && frame.sid === sid).length, 1,
        'the acquire is forwarded on the sign-in session alone');
        trunk.receive({ t: 'term.ctl.state', ch, sid, generation: 1, incarnation: 'inc-1', state: 'granted', epoch: granted });
        assert.equal(seen.findLast(frame => frame.t === 'term.ctl.state')!.state, 'granted');
      },
      /** The workstation ends this phone's control. */
      lose(state = 'taken-back', ended = epoch) {
        trunk.receive({ t: 'term.ctl.state', ch, sid, generation: 1, incarnation: 'inc-1', state, epoch: ended } as any);
      },
      stop() { trunk.receive({ t: 'term.exit', ch, sid, code: 0 }); },
      async bootstrap(from = false) {
        const response = await app.request(`/api/v1/chat/sessions/${sid}/bootstrap`, {
          headers: { ...headers(), ...(from && cursor ? { 'Last-Event-ID': cursor } : {}) } });
        assert.equal(response.status, 200);
        const body = await response.json() as any;
        cursor = body.cursor;
        return body;
      },
      async stream() {
        const response = await app.request(`/api/v1/chat/sessions/${sid}/stream`, {
          headers: { ...headers(), 'Last-Event-ID': cursor! } });
        const reader = response.body!.getReader();
        t.after(() => reader.cancel());
        const read = async () => new TextDecoder().decode((await reader.read()).value);
        assert.match(await read(), /stream_ready/);
        return read;
      },
      /** The workstation tells this view records of the examples, as the next ones of its conversation. */
      async tell(...records: any[]) {
        for (const record of records) {
          const frame = { ...record, ch, s: hop++, cliSeq: ++cliSeq };
          trunk.receive(frame, trunkRecordJcsBytes(frame).length);
          feeds.get(ref)?.drain(Infinity);
          await tick();
        }
      },
      /** One record of the conversation does not arrive. */
      skip() { cliSeq++; },
      /** The workstation tells records that the page does not read yet: the site grants no more room. */
      async unread(...records: any[]) {
        for (const record of records) {
          const frame = { ...record, ch, s: hop++, cliSeq: ++cliSeq };
          trunk.receive(frame, trunkRecordJcsBytes(frame).length);
          await tick();
        }
      },
      post(body: object, extra: Record<string, string> = {}, path = answersPath) {
        return app.request(path, {
          method: 'POST', body: JSON.stringify(body),
          headers: { ...headers(), 'Content-Type': 'application/json', 'Idempotency-Key': yes.request.headers['Idempotency-Key'], ...extra },
        });
      },
      upload(body: string | ReadableStream<Uint8Array> = 'hi', extra: Record<string, string> = {}, signal?: AbortSignal, id = sid) {
        return app.request(`/api/v1/chat/sessions/${id}/files`, {
          method: 'POST', body, signal, duplex: 'half',
          headers: { ...headers(), 'Content-Length': '2', 'X-Remote-Revision': '1', 'Idempotency-Key': 'upload-1',
            'X-Remote-File-Name': 'notes.txt', 'X-Remote-File-Sha256': sha256('hi'), ...extra },
        } as RequestInit);
      },
      fileRecord(record: { kind: string } & Record<string, unknown>, t: 'x-sx-options' | 'x-sx-file' = 'x-sx-file') {
        const frame = { v: 1, t, ch, s: ++hop, ...record };
        trunk.receive(frame as Parameters<typeof trunk.receive>[0], trunkRecordJcsBytes(frame).length);
      },
      sendInput(data: string, files?: readonly string[], inSeq = 1, ackThrough = 0) {
        conn.receive({ t: 'term.in', ch: 2, sid, generation: 1, incarnation: 'inc-1', origin: 'user',
          epoch, inSeq, ackThrough, dataB64: Buffer.from(data).toString('base64'), chat: true, ...(files && { files }) });
      },
      feed: () => feeds.get(ref)!,
      /** The phone's frames, for its control state. */
      seen,
    };
  }

  /** A phone in control that reads the conversation, with a workstation that takes answers. */
  async function reading(says = capabilities.on.record) {
    const a = phone();
    await a.take();
    await a.bootstrap();
    await a.tell(says);
    return a;
  }

  /** The card as the page reads it, with its handle. */
  async function shown(reader: ReturnType<typeof phone>, card: any) {
    await reader.tell(card.started, card.record);
    const { displayId } = card.record.payload.data.metadata;
    const { events } = await reader.bootstrap();
    return events.find((event: any) => event.data.state === 'approval_required' && event.data.displayId === displayId);
  }

  return {
    clock, broker, controlState, state, rows, logs, frames, sessions, phone, reading, shown,
    answerIntent: answerIntent.promise, inputIntent: inputIntent.promise,
    disconnect: () => trunk.disconnect(),
    /** The workstation misses a pong: the site tells its pages that it is away, and keeps the leases. */
    quiet: (on: boolean) => trunk.quiet(on),
    receiptsOf: (view: ChatView) => store.receipts(view, clock.now()),
    sent: () => frames.filter(frame => frame.t === 'sx.permission').map(({ ch, ...rest }: any) => rest),
    inputs: () => frames.filter(frame => frame.t === 'sx.input'),
    answerRows: () => rows.filter(row => row.event.startsWith('sx-permission')),
  };
}
type Site = ReturnType<typeof site>;
type Phone = ReturnType<Site['phone']>;
const ofAudit = (row: any, like: any) => Object.fromEntries(Object.keys(like).map(key => [key, row[key]]));

const files = { types: ['text'], maxFiles: 4, maxBytes: 10 * 1024 * 1024 };
const announceFiles = (phone: Phone, revision = 1, offer: object | null = files) =>
  phone.fileRecord({ kind: 'state', revision, ...(offer && { files: offer }) }, 'x-sx-options');

test('should require a signed-in controller and a current file offer before reading bytes', async t => {
  const s = site(t);
  const phone = s.phone();
  await phone.bootstrap();
  assert.deepEqual(s.frames.filter(frame => frame.t === 'x-sx-options'), [{ t: 'x-sx-options', ch: phone.ch, kind: 'query' }]);
  const read = await phone.stream();
  announceFiles(phone);
  assert.match(await read(), /"state":"session_options"/);
  assert.equal((await phone.upload('hi', { cookie: 'signed-out' })).status, 401);
  assert.equal((await phone.upload('hi', { origin: 'https://other.example' })).status, 403);
  assert.equal((await phone.upload('hi', { 'X-Remote-View': 'old' })).status, 403);
  assert.equal((await phone.upload('hi', {}, undefined, 'another-session')).status, 403);
  assert.equal((await phone.upload()).status, 403);
  await phone.take();
  assert.equal((await phone.upload('hi', { 'Content-Length': '' })).status, 400);
  assert.equal((await phone.upload('hi', { 'Content-Length': String(files.maxBytes + 1) })).status, 413);
  assert.equal((await phone.upload('hi', { 'X-Remote-File-Name': 'picture.jpg' })).status, 415);
  assert.equal((await phone.upload('hi', { 'X-Remote-Revision': '2' })).status, 409);
  assert.equal((await phone.upload('too long')).status, 413);
  assert.equal(s.frames.filter(frame => frame.t === 'x-sx-file').length, 0);
  announceFiles(phone, 2, null);
  assert.match(await read(), /"revision":2/);
  assert.equal((await phone.upload('hi', { 'X-Remote-Revision': '2' })).status, 415);
});

test('should forward at most sixteen pieces and wait for the workstation receipt', async t => {
  const s = site(t);
  const phone = await s.reading();
  announceFiles(phone);
  const body = 'x'.repeat(4096 * 17 + 1);
  const pending = phone.upload(body, { 'Content-Length': String(body.length), 'X-Remote-File-Sha256': sha256(body) });
  await settle();
  const pieces = () => s.frames.filter(frame => frame.t === 'x-sx-file' && frame.kind === 'piece');
  assert.equal(pieces().length, 16);
  assert.equal((await phone.upload()).status, 409);
  const first = pieces()[0];
  assert.ok(first.t === 'x-sx-file' && first.kind === 'piece' && 'size' in first);
  const { upload } = first;
  assert.equal(first.size, body.length);
  assert.equal(first.epoch, epoch);
  assert.equal(first.sha256, sha256(body));
  for (let next = 1; next <= 16; next++) phone.fileRecord({ kind: 'got', upload, next });
  await settle();
  assert.equal(pieces().length, 18);
  phone.fileRecord({ kind: 'got', upload, next: 17 });
  phone.fileRecord({ kind: 'got', upload, next: 18 });
  const file = 'A'.repeat(22);
  phone.fileRecord({ kind: 'kept', upload, file, name: 'notes.txt' });
  assert.deepEqual(await replyOf(await pending), [201, { file, name: 'notes.txt' }]);
  phone.sendInput(' ', [file]);
  await settle();
  assert.deepEqual(s.frames.findLast(frame => frame.t === 'term.in')?.files, [file]);
  assert.ok(s.rows.some(row => row.event === 'sx-file-intent'));
  assert.doesNotMatch(JSON.stringify(s.rows), /notes\.txt|dataB64|sha256/i);
});

test('should drop incomplete uploads on abort, lost control and workstation silence', async t => {
  for (const ended of ['abort', 'control', 'timeout', 'final acknowledgement without receipt'] as const) await t.test(ended, async t => {
    const s = site(t);
    const phone = await s.reading();
    announceFiles(phone);
    const abort = new AbortController();
    const body = ended === 'abort' ? new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(4096)); },
    }) : 'hi';
    const pending = phone.upload(body, ended === 'abort' ? { 'Content-Length': '4097' } : {}, abort.signal);
    await settle();
    const first = s.frames.find(frame => frame.t === 'x-sx-file' && frame.kind === 'piece');
    assert.ok(first?.kind === 'piece');
    if (ended === 'abort') abort.abort();
    else if (ended === 'control') phone.lose();
    else {
      if (ended === 'final acknowledgement without receipt') {
        phone.fileRecord({ kind: 'got', upload: first.upload, next: 1 });
      }
      s.clock.advance(9_999);
      assert.ok(!s.frames.some(frame => frame.t === 'x-sx-file' && frame.kind === 'drop'));
      s.clock.advance(1);
    }
    assert.equal((await pending).status, ended === 'control' ? 403 : 503);
    assert.ok(s.frames.some(frame => frame.t === 'x-sx-file' && frame.kind === 'drop'));
  });
});

test('should allow slow body reads before a piece is sent and after it is acknowledged', async t => {
  const s = site(t);
  const phone = await s.reading();
  announceFiles(phone);
  let body!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({ start(controller) { body = controller; } });
  const pending = phone.upload(stream, { 'Content-Length': '4097' });
  const pieces = () => s.frames.filter(frame => frame.t === 'x-sx-file' && frame.kind === 'piece');
  await settle();
  s.clock.advance(10_001);
  body.enqueue(new Uint8Array(4096));
  await settle();
  const first = pieces()[0];
  assert.ok(first?.kind === 'piece');
  phone.fileRecord({ kind: 'got', upload: first.upload, next: 1 });
  s.clock.advance(10_001);
  body.enqueue(new Uint8Array(1));
  body.close();
  await settle();
  assert.equal(pieces().length, 2);
  phone.fileRecord({ kind: 'got', upload: first.upload, next: 2 });
  const file = 'A'.repeat(22);
  phone.fileRecord({ kind: 'kept', upload: first.upload, file, name: 'notes.txt' });
  assert.deepEqual(await replyOf(await pending), [201, { file, name: 'notes.txt' }]);
});

test('should retain the replay receipt while the rest of the body is slow', async t => {
  const s = site(t);
  const phone = await s.reading();
  announceFiles(phone);
  let body!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({ start(controller) {
    body = controller;
    body.enqueue(new Uint8Array(4096));
  } });
  const pending = phone.upload(stream, { 'Content-Length': '4097' });
  await settle();
  const first = s.frames.find(frame => frame.t === 'x-sx-file' && frame.kind === 'piece');
  assert.ok(first?.kind === 'piece');
  const file = 'A'.repeat(22);
  phone.fileRecord({ kind: 'kept', upload: first.upload, file, name: 'notes.txt' });
  s.clock.advance(10_001);
  assert.equal(body.desiredSize, 1, 'the replay keeps draining the body');
  body.enqueue(new Uint8Array(1));
  body.close();
  assert.deepEqual(await replyOf(await pending), [201, { file, name: 'notes.txt' }]);
});

test('each card of the examples reads as its page: a handle only for an exact, eligible request', async t => {
  for (const [name, card] of Object.entries<any>(cards)) await t.test(name, async t => {
    const s = site(t);
    const a = await s.reading();
    const event = await s.shown(a, card);
    const { requestId } = card.record.payload.data.metadata;
    const { approvalId } = event.data;
    assert.equal(handleShape.test(String(approvalId)), typeof requestId === 'string');
    assert.equal(event.data.reason, typeof requestId === 'string' ? undefined : 'choices-unavailable');
    if (card.page) assert.deepEqual(pageOf(event), approvalId ? withHandle(card.page, approvalId) : card.page);
    // The native request ID never leaves the site.
    if (requestId) assert.ok(!JSON.stringify(await a.bootstrap()).includes(requestId));
  });
});

test('each request of the examples gives its record and its replies', async t => {
  assert.equal(examples.audit[0].approvalSha256, sha256(yes.request.body.approvalId), 'the audit keeps the SHA-256 of the handle text');
  for (const { name, card: which, request, replies, record, receipt, resolved } of examples.answers) await t.test(name, async t => {
    const s = site(t);
    const a = await s.reading();
    const card = cards[which];
    const event = await s.shown(a, card);
    const { approvalId } = event.data;
    assert.match(approvalId, handleShape);
    assert.equal(Buffer.from(approvalId, 'base64url').length, 24);
    assert.deepEqual(pageOf(event), withHandle(card.page, approvalId));
    assert.equal(request.path, answersPath);
    const body = withHandle(request.body, approvalId);
    const key = { 'Idempotency-Key': request.headers['Idempotency-Key'] };
    assert.deepEqual(await replyOf(await a.post(body, key)), [replies[0].status, withHandle(replies[0].body, approvalId)]);
    // The site sets the epoch of this controller and the end of its grant, not the page.
    assert.deepEqual(s.sent(), [recordOf(record)]);
    await a.tell(receipt.record);
    assert.deepEqual(await replyOf(await a.post(body, key)), [replies[1].status, withHandle(replies[1].body, approvalId)]);
    const told = await a.bootstrap();
    assert.deepEqual(told.receipts, [withHandle(receipt.bootstrap, approvalId)]);
    assert.deepEqual(pageOf(told.events.at(-1)), withHandle(receipt.page, approvalId));
    await a.tell(resolved.record);
    const after = await a.bootstrap();
    assert.deepEqual(pageOf(after.events.at(-1)), resolved.page);
    assert.deepEqual(after.pending, []);
    assert.equal(s.sent().length, 1);
    // Both audit lines carry the fingerprint of the handle and the result, never the answer.
    assert.deepEqual(s.answerRows().map((row, i) => ofAudit(row, examples.audit[i])),
      examples.audit.map((row: any) => ({ ...row, approvalSha256: sha256(approvalId) })));
  });
});

/** How the site comes to each refusal of the examples. A returned step ends what the setup holds. */
const refusals: Record<string, (s: Site, a: Phone, approvalId: string) => Promise<void | (() => Promise<void>)>> = {
  async 'control was lost'(_, a) {
    a.lose();
  },
  async 'control must be taken again'(_, a) {
    await a.tell(capabilitiesWith({ revision: about.revision + 1 }, 'view:4'));
  },
  async 'another message is on its way'(s, a) {
    const edit = await s.shown(a, cards.edit);
    const pending = await a.post({ approvalId: edit.data.approvalId, argsDigest: edit.data.argsDigest, decision: 'deny' },
      { 'Idempotency-Key': '7:edit-0123456789abcdef' });
    assert.equal(pending.status, 202);
  },
  async 'the request is over'(_, a) {
    await a.tell(yes.resolved.record);
  },
  async 'another phone answered'(s, a) {
    // The workstation gives control to phone B, which answers first.
    a.lose();
    const b = s.phone('owner-b');
    await b.bootstrap();
    await b.tell(capabilities.on.record);
    const other = await s.shown(b, cards.bash);
    await b.take(epoch + 1);
    const response = await b.post({ ...yes.request.body, approvalId: other.data.approvalId },
      { 'X-Remote-Epoch': String(epoch + 1), 'Idempotency-Key': `${epoch + 1}:phone-b-0123456789abcdef` });
    assert.equal(response.status, 202);
    b.lose('taken-back', epoch + 1);
    await a.take(epoch + 2);
  },
  async 'the same tap is still being handled'(s, a, approvalId) {
    const release = Promise.withResolvers<void>();
    s.state.hold = release.promise;
    const first = a.post({ ...yes.request.body, approvalId });
    await s.answerIntent;
    return async () => {
      release.resolve();
      assert.equal((await first).status, 202);
    };
  },
  async 'another choice under the same key'(_, a, approvalId) {
    assert.equal((await a.post({ ...yes.request.body, approvalId })).status, 202);
  },
  async 'the audit or the link is not there'(s) {
    s.state.auditing = 'throw';
  },
};

test('each refusedBySite sends nothing', async t => {
  for (const { name, card: which, path, body, reply } of examples.refusedBySite) await t.test(name, async t => {
    const s = site(t);
    const a = await s.reading(name === 'the two bits are not on' ? capabilities.off.record : capabilities.on.record);
    const event = await s.shown(a, cards[which ?? 'bash']);
    // A card that takes no answer has no handle: a page could only send one it made up.
    const approvalId = event.data.approvalId ?? 'Z'.repeat(32);
    const done = await refusals[name]?.(s, a, approvalId);
    const sent = s.sent();
    const audited = s.answerRows().length;
    const later: Record<string, string> = name === 'another phone answered' ? { 'X-Remote-Epoch': String(epoch + 2),
      'Idempotency-Key': `${epoch + 2}:late-0123456789abcdef` } : {};
    const response = await a.post(body.approvalId ? { ...body, approvalId } : body, later, path ?? answersPath);
    assert.deepEqual(await replyOf(response), [reply.status, reply.body]);
    assert.deepEqual(s.sent(), sent, 'the refused answer never reaches the workstation');
    assert.equal(s.answerRows().length, audited, 'and writes no audit line');
    assert.equal(JSON.stringify(s.frames).includes(approvalId), false);
    await done?.();
  });
});

test('each refusal of the workstation reaches the card it was for, and only that one', async t => {
  for (const { name, card: which, record, receipt } of examples.refusedByWorkstation) await t.test(name, async t => {
    const s = site(t);
    const a = await s.reading();
    // The card of the workstation names the request and the digest that the record answers.
    const card = cardWith(cards[which], { requestId: record.requestId, argsDigest: record.argsDigest });
    const { data: { approvalId } } = await s.shown(a, card);
    const decision = record.decision === 'allow' ? 'allow-once' : 'deny';
    const body = { approvalId, argsDigest: record.argsDigest, decision, ...(record.answers ? { answers: record.answers } : {}) };
    assert.equal((await a.post(body)).status, 202);
    // The site sends no words with a no and no record without the epoch: the others are the same.
    if (record.epoch && !record.words) assert.deepEqual(s.sent(), [recordOf(record)]);
    assert.equal(s.sent().length, 1);
    const metadata = { ...receipt.record.payload.data.metadata, requestId: 'another-request' };
    await a.tell({ ...receipt.record, payload: { ...receipt.record.payload, turnId: 'view:another-request',
      data: { ...receipt.record.payload.data, metadata } } });
    assert.deepEqual((await a.bootstrap()).receipts, [{ approvalId, disposition: 'pending' }], 'a receipt for another request settles nothing');
    await a.tell(receipt.record);
    const told = await a.bootstrap();
    assert.deepEqual(pageOf(told.events.at(-1)), withHandle(receipt.page, approvalId));
    assert.deepEqual(told.receipts, [withHandle(receipt.bootstrap, approvalId)]);
    assert.deepEqual(s.answerRows().map(row => [row.phase, row.outcome, row.reason]),
      [['intent', undefined, undefined], ['outcome', 'refused', 'native-refusal']]);
  });
});

test('an unconfirmed answer is unknown, never sent twice, and only its own receipt settles it', async t => {
  const { workstation, siteTimeout, lostLink } = examples.unconfirmed;
  await t.test('the workstation could not prove it', async t => {
    const s = site(t);
    const a = await s.reading();
    const { data: { approvalId } } = await s.shown(a, cards.bash);
    assert.equal((await a.post({ ...yes.request.body, approvalId })).status, 202);
    await a.tell(workstation.record);
    const told = await a.bootstrap();
    assert.deepEqual(pageOf(told.events.at(-1)), withHandle(workstation.page, approvalId));
    assert.deepEqual(told.receipts, [withHandle(workstation.bootstrap, approvalId)]);
    assert.deepEqual(s.answerRows().map(row => [row.outcome, row.reason]), [[undefined, undefined], ['uncertain', 'native-uncertain']]);
    assert.equal(s.sent().length, 1);
  });
  await t.test('no receipt within 30 s', async t => {
    const s = site(t);
    const a = await s.reading();
    const { data: { approvalId } } = await s.shown(a, cards.bash);
    const body = { ...yes.request.body, approvalId };
    assert.equal((await a.post(body)).status, 202);
    s.clock.advance(examples.limits.siteWaitMs - 1);
    assert.deepEqual((await a.bootstrap()).receipts, [{ approvalId, disposition: 'pending' }]);
    s.clock.advance(1);
    const { notice } = a.feed();
    assert.match(String(notice?.streamId), /^view:[0-9a-f]{24}$/);
    assert.deepEqual(pageOf({ ...notice, streamId: siteTimeout.data.streamId }), withHandle(siteTimeout, approvalId));
    const timedOut = { approvalId, disposition: 'uncertain', reason: 'timeout' };
    assert.deepEqual((await a.bootstrap()).receipts, [timedOut]);
    // The same tap again is the same answer: no second record.
    assert.deepEqual(await replyOf(await a.post(body)), [200, timedOut]);
    // Its own receipt, even late, still settles it, and the audit keeps its one outcome.
    await a.tell(yes.receipt.record);
    assert.deepEqual((await a.bootstrap()).receipts, [withHandle(yes.receipt.bootstrap, approvalId)]);
    assert.equal(s.sent().length, 1);
    assert.deepEqual(s.answerRows().map(row => [row.outcome, row.reason]), [[undefined, undefined], ['uncertain', 'timeout']]);
  });
  await t.test('the link is lost before the receipt', async t => {
    const s = site(t);
    const a = await s.reading();
    const { data: { approvalId } } = await s.shown(a, cards.bash);
    assert.equal((await a.post({ ...yes.request.body, approvalId })).status, 202);
    const view = s.broker.resolveChatView(a.session, a.ref, sid)!;
    s.disconnect();
    await tick();
    assert.equal(a.feed().closed, true);
    assert.deepEqual(s.receiptsOf(view), [withHandle(lostLink.bootstrap, approvalId)]);
    assert.deepEqual(s.answerRows().map(row => [row.outcome, row.reason]), [[undefined, undefined], ['uncertain', 'lost-link']]);
    assert.equal(s.sent().length, 1);
  });
});

test('two phones, opposite choices: one record', async t => {
  const s = site(t);
  const a = s.phone('owner-a');
  const b = s.phone('owner-b');
  for (const reader of [a, b]) {
    await reader.bootstrap();
    await reader.tell(capabilities.on.record);
  }
  const [mine, theirs] = [await s.shown(a, cards.bash), await s.shown(b, cards.bash)];
  assert.notEqual(mine.data.approvalId, theirs.data.approvalId, 'each view has its own handle');
  const allow = { ...yes.request.body, approvalId: mine.data.approvalId };
  const deny = { ...no.request.body, approvalId: theirs.data.approvalId };
  // B can borrow neither the handle nor the view of A, and without its own grant it cannot answer.
  assert.deepEqual(await replyOf(await b.post(allow, { 'Idempotency-Key': '7:borrowed-0123456789abcdef' })),
    [403, { reason: 'not-controller' }]);
  assert.deepEqual(await replyOf(await b.post(allow, { 'X-Remote-View': a.ref, 'Idempotency-Key': '7:borrowed-view-0123456789' })),
    [403, { reason: 'view' }]);
  assert.deepEqual(await replyOf(await b.post(deny, { 'Idempotency-Key': '7:ungranted-0123456789abcdef' })),
    [403, { reason: 'not-controller' }]);
  await a.take();
  assert.equal((await a.post(allow)).status, 202);
  assert.deepEqual(await replyOf(await b.post(deny, { 'Idempotency-Key': '7:phone-b-0123456789abcdef' })),
    [403, { reason: 'not-controller' }]);
  assert.equal((await b.bootstrap()).events.at(-1).data.approvalId, undefined, 'B shows no button any more');
  // Control moves to B: the request stays answered once, and the old epoch of A cannot act.
  await a.tell(yes.resolved.record); // only A has seen the resolution
  a.lose();
  await b.take(epoch + 1);
  // B's original handle, epoch 8 and a fresh key, before B receives its own closure:
  // the resolution A saw has ended the offer in every view.
  assert.deepEqual(await replyOf(await b.post(allow, { 'X-Remote-Epoch': String(epoch + 1), 'Idempotency-Key': '8:borrowed-0123456789abcdef' })),
    [409, { reason: 'stale-request' }]);
  assert.deepEqual(await replyOf(await b.post(deny, { 'X-Remote-Epoch': String(epoch + 1), 'Idempotency-Key': '8:phone-b-0123456789abcdef' })),
    [409, { reason: 'stale-request' }]);
  assert.deepEqual(await replyOf(await a.post(allow, { 'Idempotency-Key': '7:delayed-a-0123456789abcd' })),
    [403, { reason: 'not-controller' }]);
  assert.deepEqual(s.sent(), [recordOf(yes.record)]);
});

test('a consumed UUID cannot return on another turn after display retirement', async t => {
  const s = site(t);
  const a = await s.reading();
  const { data: { approvalId } } = await s.shown(a, cards.bash);
  assert.equal((await a.post({ ...yes.request.body, approvalId })).status, 202);
  await a.tell(yes.receipt.record, yes.resolved.record);
  s.clock.advance(120_001);
  const alias = cardWith(cards.bash, { displayId: 'alias' });
  for (const record of [alias.started, alias.record]) record.payload.turnId = 'another-turn';
  const again = await s.shown(a, alias);
  assert.equal(again.data.approvalId, undefined);
  assert.deepEqual(s.sent(), [recordOf(yes.record)]);
});

for (const resolvedFirst of [false, true]) test(`a late opposite answer from a different watch sends nothing (${resolvedFirst ? 'resolved' : 'claimed'})`, async t => {
  const s = site(t);
  const a = await s.reading();
  const b = s.phone('owner-b');
  await b.bootstrap();
  await b.tell({ ...capabilities.on.record, producer: peerProducer });
  const peer = peerBash();
  assert.equal(peer.record.payload.data.metadata.requestId, cards.bash.record.payload.data.metadata.requestId);
  assert.notEqual(peer.record.producer, cards.bash.record.producer);
  const first = await s.shown(a, cards.bash);
  const second = await s.shown(b, peer);
  assert.notEqual(first.data.displayId, second.data.displayId);
  assert.notEqual(first.data.approvalId, second.data.approvalId);
  assert.equal((await a.post({ ...yes.request.body, approvalId: first.data.approvalId })).status, 202);
  await a.tell(yes.receipt.record, yes.resolved.record);
  a.lose();
  await b.take(epoch + 1);
  const deny = { ...no.request.body, approvalId: second.data.approvalId };
  const later = { 'X-Remote-Epoch': String(epoch + 1) };
  const resolved = clone(yes.resolved.record);
  resolved.producer = peerProducer;
  resolved.payload.turnId = peerDisplay;
  resolved.payload.data.metadata.displayId = peerDisplay;
  if (resolvedFirst) await b.tell(resolved);
  assert.deepEqual(await replyOf(await b.post(deny, { ...later, 'Idempotency-Key': '8:stale-0123456789abcdef' })),
    [409, { reason: resolvedFirst ? 'stale-request' : 'already-claimed' }]);
  assert.deepEqual(s.sent(), [recordOf(yes.record)]);
  assert.deepEqual(s.answerRows().map(row => [row.phase, row.outcome]), [['intent', undefined], ['outcome', 'applied']]);
});

for (const shared of [true, false]) for (const action of ['claimed', 'replaced', 'invalidated', 'resolved']) {
  test(`sibling ${action} on ${shared ? 'matching' : 'independent'} watch identities`, async t => {
    const s = site(t);
    const a = await s.reading();
    const b = s.phone('owner-b');
    await b.bootstrap();
    await b.tell(shared ? capabilities.on.record : { ...capabilities.on.record, producer: peerProducer });
    const { data: { approvalId } } = await s.shown(a, cards.bash);
    const original = await s.shown(b, shared ? cards.bash : peerBash());
    const read = await b.stream();
    const update = read();
    if (action === 'claimed') assert.equal((await a.post({ ...yes.request.body, approvalId })).status, 202);
    if (action === 'replaced') {
      const refresh = cardWith(cards.bash, { detail: 'changed' });
      refresh.record.payload.sequence = 3;
      await a.tell(refresh.record);
    }
    if (action === 'invalidated') await a.tell(capabilitiesWith({ revision: about.revision + 1 }, 'view:new'));
    if (action === 'resolved') await a.tell(yes.resolved.record);
    s.clock.advance(25_000); // an unchanged reader gets only a heartbeat
    const frame = await update;
    if (!shared && action !== 'claimed') {
      assert.doesNotMatch(frame, /approval_offers/);
      assert.equal((await b.bootstrap()).events.at(-1).data.approvalId, original.data.approvalId);
      return;
    }
    assert.match(frame, /"state":"approval_offers","approvalIds":\[\]/);
    assert.ok(!frame.includes(yes.record.requestId));
    assert.equal((await b.bootstrap()).events.at(-1).data.approvalId, undefined);
    assert.equal((await b.post({ ...no.request.body, approvalId: original.data.approvalId },
      { 'Idempotency-Key': '7:other-0123456789abcdef' })).status, 403);
  });
}

test('a returning phone gets the suppressed offer on rollback after control loss', async t => {
  const s = site(t);
  const a = await s.reading();
  const { data: { approvalId } } = await s.shown(a, cards.bash);
  const release = Promise.withResolvers<void>();
  s.state.hold = release.promise;
  const first = a.post({ ...yes.request.body, approvalId });
  await s.answerIntent;
  const b = s.phone('owner-b');
  await b.bootstrap();
  await b.tell(capabilities.on.record);
  assert.equal((await s.shown(b, cards.bash)).data.approvalId, undefined);
  const read = await b.stream();
  const update = read();
  a.lose();
  release.resolve();
  assert.equal((await first).status, 409);
  const fresh = (await b.bootstrap()).events.at(-1).data.approvalId;
  assert.match(String(fresh), handleShape);
  s.clock.advance(25_000);
  assert.ok((await update).includes(fresh));
  await b.take(epoch + 1);
  assert.equal((await b.post({ ...no.request.body, approvalId: fresh },
    { 'X-Remote-Epoch': '8', 'Idempotency-Key': '8:other-0123456789abcdef' })).status, 202);
  assert.equal(s.sent().length, 1);
});

for (const collision of [false, true]) test(`rollback replaces a handle refused by a ${collision ? 'display collision' : 'native claim'}`, async t => {
  const s = site(t);
  const a = await s.reading();
  const b = s.phone('owner-b');
  await b.bootstrap();
  await b.tell(collision ? capabilities.on.record : { ...capabilities.on.record, producer: peerProducer });
  const alias = cardWith(cards.bash, { requestId: '00000001-1111-4222-8333-999999999999' });
  const first = await s.shown(a, cards.bash);
  const second = await s.shown(b, collision ? alias : peerBash());
  const release = Promise.withResolvers<void>();
  s.state.hold = release.promise;
  const pending = a.post({ ...yes.request.body, approvalId: first.data.approvalId });
  await s.answerIntent;
  try {
    a.lose();
    await b.take(epoch + 1);
    assert.deepEqual(await replyOf(await b.post({ ...no.request.body, approvalId: second.data.approvalId },
      { 'X-Remote-Epoch': '8', 'Idempotency-Key': '8:suppressed-0123456789abcdef' })), [409, { reason: 'already-claimed' }]);
  } finally {
    release.resolve();
  }
  assert.equal((await pending).status, 409);
  const own = (await a.bootstrap()).events.at(-1).data.approvalId;
  assert.match(String(own), handleShape);
  assert.notEqual(own, first.data.approvalId, 'the claimant received a pre-dispatch refusal that locks its handle');
  const fresh = (await b.bootstrap()).events.at(-1).data.approvalId;
  assert.match(String(fresh), handleShape);
  assert.notEqual(fresh, second.data.approvalId);
  assert.deepEqual(s.sent(), []);
});

test('a parked suppressed view rereads the open request after rollback', async t => {
  const s = site(t);
  const a = await s.reading();
  const b = s.phone('owner-b');
  await b.bootstrap();
  await b.tell({ ...capabilities.on.record, producer: peerProducer });
  const peer = peerBash();
  const first = await s.shown(a, cards.bash);
  const second = await s.shown(b, peer);
  const release = Promise.withResolvers<void>();
  s.state.hold = release.promise;
  const pending = a.post({ ...yes.request.body, approvalId: first.data.approvalId });
  await s.answerIntent;
  a.lose();
  await b.take(epoch + 1);
  b.drop();
  assert.equal(b.feed().closed, true);
  release.resolve();
  assert.equal((await pending).status, 409);
  b.back(epoch + 1);
  assert.equal((await b.bootstrap(true)).continued, false);
  b.again();
  await b.tell({ ...capabilities.on.record, producer: peerProducer }, peer.started, peer.record);
  const fresh = (await b.bootstrap()).events.at(-1).data.approvalId;
  assert.match(String(fresh), handleShape);
  assert.notEqual(fresh, second.data.approvalId);
});

test('a non-controller cannot suppress a sibling or mark a suppressed handle as used', async t => {
  const s = site(t);
  const a = await s.reading();
  const b = s.phone('owner-b');
  await b.bootstrap();
  await b.tell({ ...capabilities.on.record, producer: peerProducer });
  const first = await s.shown(a, cards.bash);
  const second = await s.shown(b, peerBash());
  const deny = { ...no.request.body, approvalId: second.data.approvalId };
  const offers = [a.feed().offerRevision, b.feed().offerRevision];
  assert.deepEqual(await replyOf(await b.post(deny)), [403, { reason: 'not-controller' }]);
  assert.deepEqual([a.feed().offerRevision, b.feed().offerRevision], offers);
  const release = Promise.withResolvers<void>();
  s.state.hold = release.promise;
  const pending = a.post({ ...yes.request.body, approvalId: first.data.approvalId });
  await s.answerIntent;
  try {
    assert.deepEqual(await replyOf(await b.post(deny, { 'Idempotency-Key': '7:observer-0123456789abcdef' })),
      [403, { reason: 'not-controller' }]);
    a.lose();
  } finally { release.resolve(); }
  assert.equal((await pending).status, 409);
  assert.equal((await b.bootstrap()).events.at(-1).data.approvalId, second.data.approvalId);
});

test('rollback replaces a suppressed handle whose POST was refused before permission lookup', async t => {
  const s = site(t);
  const a = s.phone('owner-a');
  await a.bootstrap();
  await a.tell(capabilities.on.record);
  const b = s.phone('owner-b');
  await b.take();
  await b.bootstrap();
  await b.tell({ ...capabilitiesWith({ literalInput: 'installed-qualified', readyForInput: true }), producer: peerProducer });
  const answer = Promise.withResolvers<void>();
  const input = Promise.withResolvers<void>();
  s.state.hold = answer.promise;
  s.state.inputHold = input.promise;
  const message = b.post({ content: 'Continue' }, { 'Idempotency-Key': '7:message-0123456789abcdef' }, messagesPath);
  await s.inputIntent;
  const first = await s.shown(a, cards.bash);
  const peer = await s.shown(b, peerBash());
  b.lose();
  await a.take(epoch + 1);
  const pending = a.post({ ...yes.request.body, approvalId: first.data.approvalId },
    { 'X-Remote-Epoch': '8', 'Idempotency-Key': '8:claim-0123456789abcdef' });
  await s.answerIntent;
  try {
    a.lose('taken-back', epoch + 1);
    await b.take(epoch + 2);
    assert.deepEqual(await replyOf(await b.post({ ...no.request.body, approvalId: peer.data.approvalId },
      { 'X-Remote-Epoch': '9', 'Idempotency-Key': '9:suppressed-0123456789abcdef' })), [409, { reason: 'in-progress' }]);
    b.lose('taken-back', epoch + 2);
  } finally { answer.resolve(); input.resolve(); }
  assert.equal((await message).status, 409);
  assert.equal((await pending).status, 409);
  const fresh = (await b.bootstrap()).events.at(-1).data.approvalId;
  assert.match(String(fresh), handleShape);
  assert.notEqual(fresh, peer.data.approvalId);
  assert.deepEqual(s.sent(), []);
});

test('a sibling rollback preserves the handle of an answer still on its way to the site', async t => {
  const s = site(t);
  const a = await s.reading();
  const b = s.phone('owner-b');
  await b.bootstrap();
  await b.tell({ ...capabilities.on.record, producer: peerProducer });
  const first = await s.shown(a, cards.bash);
  const { data: { approvalId } } = await s.shown(b, peerBash());
  const read = await b.stream();
  const release = Promise.withResolvers<void>();
  s.state.hold = release.promise;
  const pending = a.post({ ...yes.request.body, approvalId: first.data.approvalId });
  await s.answerIntent;
  const arrive = Promise.withResolvers<void>();
  const second = arrive.promise.then(() => b.post({ ...no.request.body, approvalId },
    { 'X-Remote-Epoch': String(epoch + 1), 'Idempotency-Key': '8:delayed-0123456789abcdef' }));
  try {
    assert.match(await read(), /"approvalIds":\[\]/);
    a.lose();
    await b.take(epoch + 1);
    release.resolve();
    assert.equal((await pending).status, 409);
    const restored = await read();
    assert.match(restored, new RegExp(`"approvalIds":\\["${approvalId}"\\]`));
    assert.doesNotMatch(restored, /"restored"/);
    const revision = b.feed().offerRevision;
    assert.equal((await b.bootstrap()).events.at(-1).data.approvalId, approvalId);
    assert.equal(b.feed().offerRevision, revision, 'bootstrap leaves the offer unchanged');
  } finally {
    release.resolve();
    arrive.resolve();
  }
  assert.deepEqual(await replyOf(await second), [202, { approvalId, disposition: 'pending' }]);
  assert.deepEqual(s.sent().map(({ decision }) => decision), [no.record.decision]);
});

for (const replay of [false, true]) test(`an answered request keeps the sibling checkpoint after ${replay ? 'replay' : 'suppression'}`, async t => {
  const s = site(t);
  const a = await s.reading();
  const { data: { approvalId } } = await s.shown(a, cards.bash);
  const b = s.phone('owner-b');
  const peer = peerBash();
  const tell = async () => {
    await b.bootstrap();
    await b.tell({ ...capabilities.on.record, producer: peerProducer });
    return s.shown(b, peer);
  };
  if (!replay) assert.match(String((await tell()).data.approvalId), handleShape);
  assert.equal((await a.post({ ...yes.request.body, approvalId })).status, 202);
  if (replay) assert.equal((await tell()).data.approvalId, undefined);
  assert.ok((await b.bootstrap()).events.every((event: any) => !event.data.approvalId));
  a.lose();
  await b.take(epoch + 1);
  b.drop();
  b.back(epoch + 1);
  assert.equal((await b.bootstrap(true)).continued, true);
  assert.equal(b.feed().store.head.cliSeq, 3);
  assert.equal(s.sent().length, 1);
});

test('an unconfirmed answer leaves the next message free', async t => {
  const s = site(t);
  const a = await s.reading(capabilitiesWith({ literalInput: 'installed-qualified', readyForInput: true }));
  const { data: { approvalId } } = await s.shown(a, cards.bash);
  assert.equal((await a.post({ ...yes.request.body, approvalId })).status, 202);
  // Claude goes on: the card is resolved, the receipt of the answer does not come.
  await a.tell(yes.resolved.record);
  const message = { content: 'Merci, continue.' };
  assert.deepEqual(await replyOf(await a.post(message, { 'Idempotency-Key': '7:message-0123456789abcdef' }, messagesPath)),
    [409, { reason: 'not-ready' }], 'an answer on its way holds the message');
  s.clock.advance(examples.limits.siteWaitMs);
  const free = await a.post(message, { 'Idempotency-Key': '7:message-0123456789abcdef1' }, messagesPath);
  assert.equal(free.status, 202);
  assert.equal(s.inputs().length, 1);
  // The late receipt of the answer settles the answer, and leaves the message on its way.
  await a.tell(yes.receipt.record);
  const { receipts } = await a.bootstrap();
  assert.deepEqual(receipts.find((receipt: any) => receipt.approvalId), { approvalId, disposition: 'applied' });
  assert.equal(receipts.find((receipt: any) => receipt.inputId)?.disposition, 'pending');
  assert.equal(s.sent().length, 1);
});

test('no handle, option or word in audit, logs or address', async t => {
  const s = site(t);
  const a = await s.reading();
  const { data: { approvalId } } = await s.shown(a, cards.question);
  const answer = examples.answers.find((item: any) => item.card === 'question' && item.request.body.answers);
  assert.equal((await a.post(withHandle(answer.request.body, approvalId))).status, 202);
  assert.deepEqual(s.sent(), [recordOf(answer.record)]);
  await a.tell(answer.receipt.record);
  const text = JSON.stringify([s.rows, s.logs]);
  for (const secret of [approvalId, answer.record.requestId, answer.record.argsDigest, '"options"', '"answers"', '"words"', '"decision"']) {
    assert.equal(text.includes(secret), false, secret);
  }
  assert.equal(answersPath.includes(approvalId), false);
  // The handle stays between the site and its page: the workstation never sees it.
  assert.equal(JSON.stringify(s.frames).includes(approvalId), false);
  assert.deepEqual(s.answerRows().map(row => row.approvalSha256), [sha256(approvalId), sha256(approvalId)]);
});

test('several options and own words reach the workstation alone, and an answer that is too long gives the card back', async t => {
  const s = site(t);
  const a = await s.reading();
  const { data: { displayId, argsDigest } } = await s.shown(a, cards.question);
  const send = async (words: string, key: string) => {
    const { events } = await a.bootstrap();
    const card = events.find((event: any) => event.data.state === 'approval_required' && event.data.displayId === displayId);
    return replyOf(await a.post({ approvalId: card.data.approvalId, argsDigest, decision: 'allow-once',
      answers: [{ options: [2, 0] }, { options: [], words }] }, { 'Idempotency-Key': `${epoch}:${key}-0123456789abcdef` }));
  };
  assert.deepEqual(await send('é'.repeat(4096), 'long'), [413, { reason: 'too-large' }]);
  assert.deepEqual([s.sent(), s.answerRows()], [[], []]);
  assert.equal((await send('Mot privé', 'short'))[0], 202);
  assert.deepEqual(s.sent().map((record: any) => record.answers), [[{ options: [2, 0] }, { options: [], words: 'Mot privé' }]]);
  const told = JSON.stringify([s.rows, s.logs]);
  for (const secret of ['privé', '"words"', '"options"', '[2,0]']) assert.equal(told.includes(secret), false, secret);
  for (const row of s.answerRows()) assert.equal('byteCount' in row, false, 'the size would tell the answer');
});

test('the digest the workstation gave is the only one compared: the escapes of its request change nothing', async t => {
  // The workstation writes the invisible characters of the request as \uXXXX in `target` and keeps
  // the digest of the original arguments. The site never computes it again from `target`.
  const original = JSON.stringify({ command: 'printf "\u200b\u00a0" > out.txt', description: 'Écrit deux signes' });
  const target = original.replace(/[\u00a0\u200b]/g, sign => '\\u' + sign.charCodeAt(0).toString(16).padStart(4, '0'));
  assert.ok(target.includes('\\u200b') && target !== original);
  assert.deepEqual(JSON.parse(target), JSON.parse(original));
  const argsDigest = sha256(original);
  assert.notEqual(argsDigest, sha256(target));
  const s = site(t);
  const a = await s.reading();
  const event = await s.shown(a, cardWith(cards.bash, { target, argsDigest }));
  assert.equal(event.data.target, target);
  const { approvalId } = event.data;
  assert.deepEqual(await replyOf(await a.post({ approvalId, argsDigest: sha256(target), decision: 'allow-once' },
    { 'Idempotency-Key': '7:recomputed-0123456789ab' })), [409, { reason: 'incomplete-request' }]);
  assert.equal((await a.post({ approvalId, argsDigest, decision: 'allow-once' })).status, 202);
  assert.deepEqual(s.sent(), [{ ...recordOf(yes.record), argsDigest }]);
});

test('a phone that does not own the session is refused before anything is read', async t => {
  const s = site(t);
  const a = await s.reading();
  const { data: { approvalId } } = await s.shown(a, cards.bash);
  const body = { ...yes.request.body, approvalId };
  s.sessions.set('stranger', { ...a.session, siteSessionId: 'site-stranger', userId: 'someone-else' });
  const cases: [Record<string, string>, unknown[], string?][] = [
    [{ origin: 'https://elsewhere.test' }, [403, { reason: 'origin' }]],
    [{ 'Sec-Fetch-Site': 'cross-site' }, [403, { reason: 'origin' }]],
    [{ cookie: 'nobody' }, [401, { reason: 'signed-out' }]],
    [{ cookie: 'stranger' }, [403, { reason: 'view' }]],
    [{ 'X-Remote-View': 'x'.repeat(32) }, [403, { reason: 'view' }]],
    [{}, [403, { reason: 'view' }], '/api/v1/chat/sessions/another-session/answers'],
    [{ 'X-Remote-Epoch': 'seven' }, [400, { reason: 'invalid-request' }]],
    [{ 'Idempotency-Key': 'a key with spaces' }, [400, { reason: 'invalid-request' }]],
    [{ 'Content-Type': 'text/plain' }, [400, { reason: 'invalid-request' }]],
    // The key is the epoch the page sends, a colon and a random nonce, as for a message.
    [{ 'Idempotency-Key': 'x' }, [409, { reason: 'stale-epoch' }]],
    [{ 'Idempotency-Key': '7:short' }, [409, { reason: 'stale-epoch' }]],
    [{ 'Idempotency-Key': '8:0123456789abcdef01234567' }, [409, { reason: 'stale-epoch' }]],
  ];
  for (const [extra, reply, path] of cases) assert.deepEqual(await replyOf(await a.post(body, extra, path)), reply, JSON.stringify(extra));
  assert.deepEqual(s.sent(), []);
  assert.equal(s.answerRows().length, 0);
  // The owner's phone still answers once afterwards.
  assert.equal((await a.post(body)).status, 202);
});

test('a card that ends while the intent is written is checked again and sends nothing', async t => {
  const s = site(t);
  const a = await s.reading();
  const { data: { approvalId } } = await s.shown(a, cards.bash);
  const release = Promise.withResolvers<void>();
  s.state.hold = release.promise;
  const posted = a.post({ ...yes.request.body, approvalId });
  await new Promise(resolve => setTimeout(resolve, 5));
  await a.tell(yes.resolved.record);
  release.resolve();
  assert.deepEqual(await replyOf(await posted), [409, { reason: 'unavailable' }]);
  assert.deepEqual(s.sent(), []);
  assert.deepEqual(s.answerRows().map(row => [row.phase, row.outcome, row.reason]),
    [['intent', undefined, undefined], ['outcome', 'refused', 'revoked']]);
});

test('a refresh during provisional intent returns a fresh handle exactly once on rollback', async t => {
  const s = site(t);
  const a = await s.reading();
  const { data: { approvalId } } = await s.shown(a, cards.bash);
  const release = Promise.withResolvers<void>();
  s.state.hold = release.promise;
  const first = a.post({ ...yes.request.body, approvalId });
  await tick();
  const refresh = clone(cards.bash.record);
  refresh.payload.sequence = 3;
  await a.tell(refresh);
  assert.equal((await a.bootstrap()).events.at(-1).data.approvalId, undefined);
  release.resolve();
  assert.equal((await first).status, 409);
  assert.equal(s.sent().length, 0);
  const fresh = (await a.bootstrap()).events.at(-1).data.approvalId;
  assert.match(String(fresh), handleShape);
  assert.notEqual(fresh, approvalId);
  for (const [key, id, status] of [['old', approvalId, 409], ['fresh', fresh, 202], ['repeat', fresh, 409]]) {
    assert.equal((await a.post({ ...yes.request.body, approvalId: id },
      { 'Idempotency-Key': '7:refresh-0123456789abcdef-' + key })).status, status);
  }
  assert.deepEqual(s.sent(), [recordOf(yes.record)]);
});

/** The audit row of an answer without what differs from one answer to the next by nature. */
const sameness = ({ opId, connectionId, approvalSha256, ...rest }: any) => rest;

test('the audit of every answer of the examples reads the same: no size, decision or option', async t => {
  const rows: unknown[][] = [];
  for (const { card: which, request, receipt } of examples.answers) {
    const s = site(t);
    const a = await s.reading();
    const { data: { approvalId } } = await s.shown(a, cards[which]);
    assert.equal((await a.post(withHandle(request.body, approvalId))).status, 202);
    await a.tell(receipt.record);
    const logged = s.logs.filter(row => row.event.startsWith('sx-permission'));
    assert.equal(logged.length, 2);
    for (const row of [...s.answerRows(), ...logged]) assert.equal('byteCount' in row, false, JSON.stringify(row));
    rows.push([...s.answerRows(), ...logged].map(sameness));
  }
  for (const each of rows) assert.deepEqual(each, rows[0]);
});

test('an answer holds its request while the request is open: past its reply, its timeout and control moving', async t => {
  const s = site(t);
  const a = s.phone('owner-a');
  const b = s.phone('owner-b');
  for (const reader of [a, b]) {
    await reader.bootstrap();
    await reader.tell(capabilities.on.record);
  }
  const [mine, theirs] = [await s.shown(a, cards.bash), await s.shown(b, cards.bash)];
  await a.take();
  assert.equal((await a.post({ ...yes.request.body, approvalId: mine.data.approvalId })).status, 202);
  // No receipt: the answer is unknown at 30 s, and its reply is forgotten after 120 s. The
  // workstation still waits, and B gets control with an epoch of its own.
  s.clock.advance(120_001);
  a.lose();
  await b.take(epoch + 1);
  const deny = { ...no.request.body, approvalId: theirs.data.approvalId };
  assert.deepEqual(await replyOf(await b.post(deny, { 'X-Remote-Epoch': String(epoch + 1), 'Idempotency-Key': '8:phone-b-0123456789abcdef' })),
    [409, { reason: 'already-claimed' }]);
  // The workstation tells the request again, under another alias: no view gets a handle for it.
  const alias = cardWith(cards.bash, { requestId: '00000001-1111-4222-8333-999999999999' });
  alias.record.payload.sequence = 3;
  await b.tell(alias.record);
  const told = (await b.bootstrap()).events.filter((event: any) => event.data.state === 'approval_required');
  assert.deepEqual(told.map((event: any) => event.data.approvalId), [undefined, undefined], 'neither the first card nor its refresh');
  // The receipt that comes late still settles the answer of A, and nothing else ever left.
  await a.tell(yes.receipt.record);
  assert.equal(pageOf((await a.bootstrap()).events.at(-1)).data.data.disposition, 'applied');
  assert.deepEqual(s.sent(), [recordOf(yes.record)]);
  // Once the workstation says the request is over, the same card asked again is a new request.
  const resolved = clone(yes.resolved.record);
  resolved.payload.sequence = 4;
  await b.tell(resolved);
  const again = cardWith(cards.bash, { requestId: '00000001-1111-4222-8333-888888888888' });
  again.record.payload.sequence = 5;
  await b.tell(again.record);
  const fresh = (await b.bootstrap()).events.findLast((event: any) => event.data.state === 'approval_required');
  assert.match(String(fresh.data.approvalId), handleShape);
});

test('a link that goes quiet, or a workstation without room for the receipt, takes nothing and keeps the request', async t => {
  await t.test('quiet while the intent is written', async t => {
    const s = site(t);
    const a = await s.reading();
    const { data: { approvalId } } = await s.shown(a, cards.bash);
    const release = Promise.withResolvers<void>();
    s.state.hold = release.promise;
    const posted = a.post({ ...yes.request.body, approvalId });
    await new Promise(resolve => setTimeout(resolve, 5));
    s.quiet(true);
    release.resolve();
    assert.deepEqual(await replyOf(await posted), [503, { reason: 'unavailable' }]);
    assert.deepEqual(s.sent(), []);
    assert.deepEqual(s.answerRows().map(row => [row.phase, row.outcome, row.reason]),
      [['intent', undefined, undefined], ['outcome', 'refused', 'link-unavailable']]);
    // Nothing is held: the same card, with another key, is refused for the same reason only.
    assert.deepEqual(await replyOf(await a.post({ ...yes.request.body, approvalId }, { 'Idempotency-Key': '7:quiet-again-0123456789ab' })),
      [503, { reason: 'unavailable' }]);
    assert.deepEqual(s.sent(), []);
  });
  await t.test('no room left for a receipt', async t => {
    const s = site(t);
    const a = await s.reading();
    const { data: { approvalId } } = await s.shown(a, cards.bash);
    // Eight records that the page has not read, receipts of other requests: the workstation may send nothing more.
    const { payload } = yes.receipt.record;
    await a.unread(...Array.from({ length: 8 }, (_, i) => ({ ...yes.receipt.record, payload: { ...payload, turnId: 'view:busy-' + i,
      data: { ...payload.data, metadata: { ...payload.data.metadata, requestId: 'busy-' + i } } } })));
    const body = { ...yes.request.body, approvalId };
    assert.deepEqual(await replyOf(await a.post(body)), [503, { reason: 'unavailable' }]);
    assert.deepEqual([s.sent(), s.answerRows()], [[], []]);
    // The page reads them, the site grants room again: the same request is answered once.
    a.feed().drain(Infinity);
    await tick();
    assert.equal((await a.post(body, { 'Idempotency-Key': '7:room-again-0123456789ab' })).status, 202);
    assert.deepEqual(s.sent(), [recordOf(yes.record)]);
  });
  // The site sees seven unread records while the workstation has already sent the eighth: one slot
  // seems free, but the crossing record takes it and the receipt would have no credit left.
  const busy = (i: number) => {
    const { payload } = yes.receipt.record;
    return { ...yes.receipt.record, payload: { ...payload, turnId: 'view:busy-' + i,
      data: { ...payload.data, metadata: { ...payload.data.metadata, requestId: 'busy-' + i } } } };
  };
  await t.test('seven seen while the eighth crosses the answer', async t => {
    const s = site(t);
    const a = await s.reading();
    const { data: { approvalId } } = await s.shown(a, cards.bash);
    await a.unread(...Array.from({ length: 7 }, (_, i) => busy(i)));
    const body = { ...yes.request.body, approvalId };
    assert.deepEqual(await replyOf(await a.post(body)), [503, { reason: 'unavailable' }]);
    await a.unread(busy(7)); // the eighth, sent before the workstation could see any answer
    assert.deepEqual([s.sent(), s.answerRows()], [[], []]);
    a.feed().drain(Infinity);
    await tick();
    assert.equal((await a.post(body, { 'Idempotency-Key': '7:crossed-0123456789abcd' })).status, 202);
    await a.tell(yes.receipt.record);
    assert.deepEqual((await a.bootstrap()).receipts, [withHandle(yes.receipt.bootstrap, approvalId)]);
    assert.deepEqual(s.sent(), [recordOf(yes.record)]);
  });
  await t.test('one record arriving between two pulls of a drained page does not refuse its tap', async t => {
    const s = site(t);
    const a = await s.reading();
    const { data: { approvalId } } = await s.shown(a, cards.bash);
    await a.unread(busy(0)); // a status of the turn, not read yet
    assert.equal((await a.post({ ...yes.request.body, approvalId })).status, 202);
    assert.deepEqual(s.sent(), [recordOf(yes.record)]);
  });
  // The page has read seven records and the site's new grant is on its way, but the workstation has
  // already sent its eighth under the old one: it has no room for a receipt and writes nothing.
  await t.test('the eighth crosses the answer of a drained page: the workstation refuses not-taken', async t => {
    const s = site(t);
    const a = await s.reading();
    const { data: { approvalId } } = await s.shown(a, cards.bash);
    await a.tell(...Array.from({ length: 7 }, (_, i) => busy(i)));
    assert.equal((await a.post({ ...yes.request.body, approvalId })).status, 202);
    assert.deepEqual(s.sent(), [recordOf(yes.record)]);
    await a.tell(busy(7)); // withheld from the site until after the write
    const { payload } = yes.receipt.record;
    await a.tell({ ...yes.receipt.record, payload: { ...payload, data: { ...payload.data,
      metadata: { ...payload.data.metadata, disposition: 'refused', reason: 'not-taken' } } } });
    const back = await a.bootstrap();
    assert.deepEqual(back.receipts, [{ approvalId, disposition: 'refused', reason: 'native-refusal' }]);
    assert.equal(back.events.findLast((event: any) => event.data.state === 'delivery').data.reason, 'not-taken',
      'the page reads the refusal it already knows');
    assert.ok(back.events.every((event: any) => event.data.state !== 'approval_required' || !event.data.approvalId),
      'and is not offered the request again');
    assert.deepEqual(s.sent(), [recordOf(yes.record)]);
    assert.deepEqual(s.answerRows().map(row => [row.phase, row.outcome, row.reason]),
      [['intent', undefined, undefined], ['outcome', 'refused', 'native-refusal']]);
  });
});

for (const cutFirst of [true, false]) test('late proof on resume: ' +
  (cutFirst ? 'disconnect then timeout' : 'timeout then disconnect'), async t => {
  const s = site(t);
  const a = await s.reading();
  const { data: { approvalId } } = await s.shown(a, cards.bash);
  const body = { ...yes.request.body, approvalId };
  assert.equal((await a.post(body)).status, 202);
  s.clock.advance(cutFirst ? 1000 : examples.limits.siteWaitMs);
  const reason = cutFirst ? 'lost-link' : 'timeout';
  const unknown = { approvalId, disposition: 'uncertain', reason };
  if (!cutFirst) assert.deepEqual((await a.bootstrap()).receipts, [unknown]);
  const before = a.ref;
  // The socket of the phone goes, and comes back on the same terminal within 30 s.
  a.drop();
  assert.equal(a.feed().closed, true);
  s.clock.advance(1000);
  a.back();
  assert.notEqual(a.ref, before, 'another view');
  const back = await a.bootstrap(true);
  assert.equal(back.continued, true);
  assert.deepEqual(back.receipts, [unknown], 'what is known of the answer, under the handle it went with');
  await a.tell(capabilitiesWith({}, 'view:back'));
  if (cutFirst) s.clock.advance(29_000);
  assert.deepEqual((await a.bootstrap()).pending, []);
  // A receipt for another request settles nothing; its own one does, through the new view.
  await a.tell({ ...yes.receipt.record, payload: { ...yes.receipt.record.payload, turnId: 'view:another',
    data: { ...yes.receipt.record.payload.data, metadata: { ...yes.receipt.record.payload.data.metadata, requestId: 'another-request' } } } });
  assert.deepEqual((await a.bootstrap()).receipts, [unknown]);
  await a.tell(yes.receipt.record);
  const proven = await a.bootstrap();
  assert.deepEqual(proven.receipts, [withHandle(yes.receipt.bootstrap, approvalId)]);
  assert.deepEqual(pageOf(proven.events.at(-1)), withHandle(yes.receipt.page, approvalId));
  // The workstation ends the lease of the socket that went, and gives control again under a new
  // epoch: neither the old handle nor the card told again sends a second answer.
  a.lose();
  await a.take(epoch + 1);
  const later = { 'X-Remote-Epoch': String(epoch + 1) };
  assert.deepEqual(await replyOf(await a.post(body, { ...later, 'Idempotency-Key': '8:after-cut-0123456789ab' })), [409, { reason: 'stale-request' }]);
  const retold = cardWith(cards.bash, {});
  retold.record.payload.sequence = 3;
  await a.tell(retold.record);
  assert.deepEqual((await a.bootstrap()).events.filter((event: any) => event.data.state === 'approval_required')
    .map((event: any) => event.data.approvalId), [undefined]);
  assert.deepEqual(s.sent(), [recordOf(yes.record)]);
  assert.deepEqual(s.answerRows().map(row => [row.phase, row.outcome, row.reason]),
    [['intent', undefined, undefined], ['outcome', 'uncertain', reason]]);
});

for (const cutFirst of [true, false]) test(`a new workstation producer leaves the result unknown after ${cutFirst ? 'disconnect' : 'timeout'}`, async t => {
  const s = site(t);
  const a = await s.reading();
  const { data: { approvalId } } = await s.shown(a, cards.bash);
  assert.equal((await a.post({ ...yes.request.body, approvalId })).status, 202);
  if (!cutFirst) s.clock.advance(examples.limits.siteWaitMs);
  await s.shown(a, cards.edit); // an unused offer forces a reread
  a.drop();
  a.back();
  assert.equal((await a.bootstrap(true)).continued, false);
  a.again();
  const peer = peerBash();
  await a.tell({ ...capabilities.on.record, producer: peerProducer }, peer.started, peer.record);
  const unknown = [{ approvalId, disposition: 'uncertain', reason: cutFirst ? 'lost-link' : 'timeout' }];
  assert.deepEqual((await a.bootstrap()).receipts, unknown, 'a fresh journal has no original receipt');
  await a.tell({ ...yes.receipt.record, producer: peerProducer });
  const { receipts, events } = await a.bootstrap();
  assert.deepEqual(receipts, unknown, 'even a matching native ID from the new producer is not proof');
  assert.equal(events.at(-1).data.state, 'delivery');
  assert.ok(events.every((e: any) => !e.data.approvalId));
  assert.equal(s.sent().length, 1);
});

test('after a cut, a request that still waits comes back as a new card answered once; an answered one never', async t => {
  const s = site(t);
  const a = await s.reading();
  const { data: { approvalId: answered } } = await s.shown(a, cards.bash);
  assert.equal((await a.post({ ...yes.request.body, approvalId: answered })).status, 202);
  s.clock.advance(examples.limits.siteWaitMs);
  const { data: { approvalId: waiting } } = await s.shown(a, cards.edit);
  await a.bootstrap();
  a.drop();
  a.back();
  // A card waited with a handle: the view starts again, and the workstation tells it all again.
  const back = await a.bootstrap(true);
  assert.equal(back.continued, false);
  a.again();
  await a.tell(capabilities.on.record, cards.bash.started, cards.bash.record, cards.edit.started, cards.edit.record);
  const told = (await a.bootstrap()).events.filter((event: any) => event.data.state === 'approval_required');
  const handles = Object.fromEntries(told.map((event: any) => [event.data.displayId, event.data.approvalId]));
  const [bash, edit] = [cards.bash, cards.edit].map(card => card.record.payload.data.metadata.displayId);
  assert.equal(handles[bash], undefined, 'the answered request has no handle');
  assert.match(String(handles[edit]), handleShape);
  assert.notEqual(handles[edit], waiting, 'the waiting one has a new handle');
  a.lose();
  await a.take(epoch + 1);
  const later = { 'X-Remote-Epoch': String(epoch + 1) };
  const edited = examples.answers.find((item: any) => item.card === 'edit');
  assert.deepEqual(await replyOf(await a.post(withHandle(edited.request.body, waiting), { ...later, 'Idempotency-Key': '8:old-handle-0123456789ab' })),
    [409, { reason: 'stale-request' }]);
  assert.equal((await a.post(withHandle(edited.request.body, handles[edit]), { ...later, 'Idempotency-Key': '8:new-handle-0123456789ab' })).status, 202);
  assert.deepEqual(await replyOf(await a.post({ ...no.request.body, argsDigest: edited.request.body.argsDigest, approvalId: handles[edit] },
    { ...later, 'Idempotency-Key': '8:second-tap-0123456789ab' })), [409, { reason: 'stale-request' }]);
  const [first, second, ...more] = s.sent();
  assert.deepEqual([first, more], [recordOf(yes.record), []]);
  const { epoch: given, grantExpiresAtMs, ...rest } = second;
  const { epoch: _, grantExpiresAtMs: __, ...expected } = recordOf(edited.record);
  assert.deepEqual([given, rest], [epoch + 1, expected]);
});

test('stops, latches, withdrawal, an old epoch or revision, a gap and an expired card refuse without sending', async t => {
  const ways: Record<string, [(s: Site, a: Phone) => unknown, unknown[], Record<string, string>?]> = {
    'signed-out socket with previously verified claims': [(s, a) => s.broker.logout(a.session.siteSessionId, a.session.expiresAt),
      [403, { reason: 'view' }]],
    'expired sign-in with previously verified claims': [(s, a) => s.clock.advance(a.session.expiresAt - s.clock.now()),
      [403, { reason: 'view' }]],
    'workstation session stopped': [(_, a) => a.stop(), [403, { reason: 'view' }]],
    'kill switch': [s => s.broker.killAll(), [403, { reason: 'view' }]],
    // A latch takes the conversation from the phone with the control: no view is left to answer from.
    'kill latch': [s => s.controlState.restrict('killed'), [403, { reason: 'view' }]],
    quarantine: [s => s.controlState.restrict('quarantined'), [403, { reason: 'view' }]],
    'sharing withdrawn': [s => s.broker.revokeShare(sid), [403, { reason: 'view' }]],
    'old epoch': [() => undefined, [403, { reason: 'not-controller' }],
      { 'X-Remote-Epoch': String(epoch - 1), 'Idempotency-Key': `${epoch - 1}:old-epoch-0123456789abcdef` }],
    'older revision': [() => undefined, [409, { reason: 'not-ready' }], { 'X-Remote-Revision': String(about.revision - 1) }],
    'control lease expired before sign-in': [s => s.clock.advance(about.grantExpiresAtMs - s.clock.now()),
      [403, { reason: 'not-controller' }]],
    'card past its deadline': [s => s.clock.advance(60_000), [409, { reason: 'stale-request' }]],
    'conversation gap': [async (_, a) => { a.skip(); await a.tell(capabilities.on.record); }, [503, { reason: 'feed-unavailable' }]],
  };
  for (const [name, [happen, reply, extra]] of Object.entries(ways)) await t.test(name, async t => {
    const s = site(t);
    const a = await s.reading();
    const card = name === 'card past its deadline' ? cardWith(cards.bash, { expiresAt: s.clock.now() + 60_000 }) : cards.bash;
    const { data: { approvalId } } = await s.shown(a, card);
    await happen(s, a);
    await tick();
    assert.deepEqual(await replyOf(await a.post({ ...yes.request.body, approvalId }, extra)), reply);
    assert.deepEqual(s.sent(), []);
    assert.equal(s.answerRows().length, 0);
  });
});

// The projection keeps a waiting turn whole: from its start, nothing of it leaves by age.
function journal() {
  const feed = new ChatFeed(sid, new VolatileJournal(new CursorSeal(), 'view'));
  let cliSeq = 0;
  const tell = (record: any, at: number) => feed.receive({ ...record, cliSeq: ++cliSeq }, at);
  return { feed, tell };
}

test('the longWait of the examples keeps its handle, its place and what follows', () => {
  const { events, readAt, expected } = examples.longWait;
  const { feed, tell } = journal();
  tell(capabilities.on.record, 0);
  for (const { at, record } of events) tell(record, at);
  const turn = feed.snapshot(readAt, true).filter(event => event.streamId === 'turn-1');
  assert.deepEqual(turn.map(event => event.sequence), expected.sequences);
  const card = turn.find(event => event.data.state === 'approval_required')!;
  assert.equal(handleShape.test(String(card.data.approvalId)), expected.handle);
  assert.equal(feed.pending(readAt).length, expected.pending);
  // Once the card is resolved, the turn leaves by age again.
  const { displayId } = events[2].record.payload.data.metadata;
  tell({ ...events[2].record, payload: { turnId: 'turn-1', sequence: 6,
    data: { status: 'approval_resolved', metadata: { displayId, outcome: 'cancelled' } } } }, readAt);
  assert.equal(feed.snapshot(readAt + 1, true).some(event => event.streamId === 'turn-1' && event.sequence === 1), false);
});

test('512 events or 1 MiB push it out: no handle', async t => {
  const { events } = examples.longWait;
  const more = (sequence: number, delta: string) => ({ ...events[4].record, payload: { turnId: 'turn-1', sequence, data: { delta } } });
  // Four rows come first: the capabilities, the message, the call and the card.
  for (const [name, count, delta] of [['512 events', 508, 'x'], ['1 MiB', 17, 'é'.repeat(30_000)]] as const) await t.test(name, () => {
    const { feed, tell } = journal();
    tell(capabilities.on.record, 0);
    for (const { at, record } of events.slice(0, 3)) tell(record, at);
    assert.equal(feed.pending(3_000).length, 1);
    assert.match(String(feed.pending(3_000)[0].approvalId), handleShape);
    for (let i = 0; i < count; i++) tell(more(4 + i, delta), 3_000 + i);
    assert.equal(feed.pending(3_000 + count).length, 1, 'still within both bounds');
    for (let i = count; i < count + 4; i++) tell(more(4 + i, delta), 3_000 + i);
    assert.deepEqual(feed.pending(3_000 + count + 4), []);
    assert.equal(feed.snapshot(3_000 + count + 4, true).some(event => event.data.state === 'approval_required'), false);
  });
});

test('a refresh of a card cannot extend its deadline, and a new revision retires the handle', () => {
  const { feed, tell } = journal();
  tell(capabilities.on.record, 0);
  const card = clone(cards.bash.record);
  Object.assign(card.payload, { turnId: 'turn-2', sequence: 1 });
  card.payload.data.metadata.expiresAt = 20;
  tell(card, 1);
  const first = feed.pending(2)[0].approvalId;
  assert.match(String(first), handleShape);
  const refresh = clone(card);
  refresh.payload.sequence = 2;
  refresh.payload.data.metadata.expiresAt = 50;
  tell(refresh, 3);
  const [again] = feed.pending(4);
  assert.notEqual(again.approvalId, first, 'a refreshed card has a new handle');
  assert.equal(again.deadline, 20);
  assert.equal(feed.snapshot(4, true).at(-1)?.data.expiresAt, 20);
  assert.deepEqual(feed.pending(20), []);
  // Nor once the card has left: the first deadline stays until the request ends.
  const late = clone(card);
  late.payload.sequence = 3;
  late.payload.data.metadata.expiresAt = 80;
  tell(late, 21);
  assert.deepEqual(feed.pending(21), []);
  assert.equal(feed.snapshot(21, true).some(event => typeof event.data.approvalId === 'string'), false);
  // Without both bits no handle is issued; a new revision takes back the one issued.
  const off = journal();
  off.tell(capabilities.off.record, 0);
  off.tell(card, 1);
  assert.equal(off.feed.pending(2)[0].approvalId, undefined);
  const live = journal();
  live.tell(capabilities.on.record, 0);
  live.tell(cardWith({ record: card }, { expiresAt: 1_000 }).record, 1);
  assert.match(String(live.feed.pending(2)[0].approvalId), handleShape);
  live.tell(capabilitiesWith({ revision: about.revision + 1 }, 'view:4'), 3);
  assert.equal(live.feed.pending(4)[0].approvalId, undefined);
});
