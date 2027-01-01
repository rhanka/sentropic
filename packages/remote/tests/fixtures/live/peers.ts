// The two counterparties of a live runtime: the pinned workstation on its trunk
// and the tabs of one browser.
import assert from 'node:assert/strict';
import { createHash, sign } from 'node:crypto';
import type { TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocket } from 'ws';
import type { PhoneRequest } from '#cluster-mesh/trunk';
import { canonicalBytes, encodeRecord, FrameDecoder } from '../../../src/server/jcs-wire.ts';
import type { ChatEvent } from '../../../src/ui/chat/reader.ts';
import { storyteller } from '../ui/story.ts';
import type { LiveRuntime } from './runtime.ts';

type Wire = Record<string, unknown>;
const identity = { generation: 1, incarnation: 'inc-1' };

/** Frames in arrival order; `next` consumes up to the first match, within 5 s. */
function inbox(label: string) {
  const frames: Wire[] = [];
  const history: Wire[] = [];
  return {
    push: (frame: Wire) => { frames.push(frame); history.push(frame); },
    records: () => history.slice(),
    /** Include frames skipped by a later next(), e.g. a leak just before a refusal. */
    all: (t: string) => history.filter(frame => frame.t === t),
    async next(t: string, matches: (frame: Wire) => boolean = () => true): Promise<Wire> {
      for (const deadline = Date.now() + 5_000; Date.now() < deadline; await sleep(5)) {
        const at = frames.findIndex((frame) => frame.t === t && matches(frame));
        if (at >= 0) return frames.splice(0, at + 1).at(-1)!;
      }
      throw new Error(`${label} never received ${t}; unread: ${JSON.stringify(frames)}`);
    },
    count: (t: string) => frames.filter((frame) => frame.t === t).length,
  };
}

/** What the workstation answers to the phone: a value, a refusal, or nothing at all. */
export type PhoneAnswers = (body: PhoneRequest) => Promise<Wire | undefined>;

/** Dials the trunk, shares `sids` and, unless `says` changes, grants every acquire. With `events` it shares one conversation too. `size`: the one of a terminal when it opens. */
export async function workstation(t: TestContext, live: LiveRuntime, sids: readonly string[] | null, expected = 'state.active',
  workspace: Wire = { workspaceId: 'ws-live' }, events?: readonly ChatEvent[], size = (_sid: string) => ({ cols: 80, rows: 24 }),
  previousEpoch = 0, clientMeta?: Wire, phone?: PhoneAnswers) {
  const socket = new WebSocket(`ws://127.0.0.1:${live.publicPort}/trunk/v1`);
  const closed = new Promise<void>(resolve => socket.once('close', () => resolve()));
  t.after(() => socket.terminate());
  const decoder = new FrameDecoder();
  const received = inbox('the workstation');
  const { nodeId, enrollmentRef: enrolmentRef } = live.config;
  let seq = 0;
  let epoch = previousEpoch;
  let catSeq = 0;
  let screen: Wire = {};
  /** The last record of each program. This opening has brought so many to the page. */
  const written: Record<string, number> = {};
  let brought = 0;
  /** What each program wrote before the page came, one text for each record, and how much of it this opening has got again. */
  const kept: Record<string, readonly string[]> = {};
  let replayed = 0;
  let resumeHint: 'cursor marker' | 'gap flag' | undefined;
  let typed = '';
  let refusal: string | undefined;
  let replyToAcquire = (_state: 'granted' | 'refused-held') => {};
  /** What it answers to who asks for control, and to a key. `later`: once `grant` is called. */
  const says: { control: 'granted' | 'refused-held' | 'later'; key: 'applied' | 'uncertain' } = { control: 'granted', key: 'applied' };
  let holdReturn = false;
  let acknowledgeReturn: (() => void) | undefined;
  const send = (frame: Wire) => socket.send(encodeRecord({ v: 1, s: ++seq, ...frame }, 32_768), { binary: true });
  let told = [...events ?? []];
  const teller = () => storyteller(told, (record) => send({ ...record }));
  let story = events && teller();
  let watch: Wire | undefined;
  let offeredFiles: object | undefined;
  let fileRevision = 0;
  let fileRefusal: string | undefined;
  const tellFiles = () => {
    if (watch && fileRevision) send({ t: 'x-sx-options', ch: watch.ch, kind: 'state', revision: fileRevision,
      ...(offeredFiles && { files: offeredFiles }) });
  };
  const tell = () => { if (watch) story?.read(watch as unknown as Parameters<typeof story.read>[0]); };
  /** `coming`: how many records it has that are still to leave. */
  const open = (gap: boolean | { fromSeq: number; toSeq: number }, coming = 0) => {
    const sid = String(screen.sid);
    send({
      ...screen, ...identity, t: 'term.opened', status: 'running', latestSeq: (written[sid] ??= 0) + coming, gap, modePrefix: '',
      controllerEpoch: epoch, holderKind: 'none', size: size(sid),
    });
  };
  const record = (at: number, text: string, segLast = true) => {
    send({ ...screen, t: 'term.out', firstSeq: at, lastSeq: at, seg: 0, segLast, dataB64: Buffer.from(text).toString('base64') });
    return { ch: screen.ch, count: ++brought };
  };
  const output = (text: string) => record(++written[String(screen.sid)], text);
  /** Until the screen of its program has left again, it takes no key on this channel. A recent one takes a Ctrl-C alone. */
  let repairs: 'recent' | 'older' | undefined;
  const takes = (data: unknown) => !repairs || (repairs === 'recent' && data === 'Aw==');
  const list = (shared: readonly string[]) => {
    const rows = shared.map(id => ({ sid: id, name: 'Work in ' + id, workStatus: 'idle', cliHost: 'claude', operable: true, ...workspace, ...identity }));
    const partCount = Math.min(rows.length, 1);
    if (partCount) send({ t: 'cat.snapshot.part', ch: 1, catSeq: ++catSeq, nodeId, snapId: 's1', part: 0, rows });
    send({ t: 'cat.snapshot.end', ch: 1, catSeq: ++catSeq, nodeId, snapId: 's1', partCount, totalRows: rows.length, truncatedRows: 0 });
  };
  const answer = (frame: Wire) => {
    const { ch, sid } = frame;
    if (frame.t === 'hello') {
      const auth = { nodeId, enrolmentRef, protocolVersions: [1, 2], clientTime: frame.serverTime, ...(clientMeta && { clientMeta }) };
      const { nonce, meshId, endpoint, tenantId, serverTime } = frame;
      const signature = sign(null, canonicalBytes({ nonce, meshId, endpoint, tenantId, serverTime, ...auth }), live.privateKey);
      send({ t: 'auth', ch: 0, ...auth, signature: signature.toString('base64') });
    } else if (frame.t === 'state.begin') {
      send({ t: 'state.applied', ch: 0, syncGeneration: 1, stateRevision: 0, imageSha256: createHash('sha256').update(canonicalBytes(frame)).digest('hex') });
    } else if (frame.t === 'ping') {
      send({ t: 'pong', ch: 0, at: frame.at, ...(frame.probeId === undefined ? {} : { probeId: frame.probeId }) });
    } else if (frame.t === 'credit' && ch === 1 && seq === 2) {
      if (sids) list(sids);
    } else if (frame.t === 'term.open' && refusal) {
      send({ t: 'err', ch, code: refusal, retryable: true });
    } else if (frame.t === 'term.open') {
      screen = { ch, sid, incarnation: identity.incarnation };
      repairs = undefined;
      brought = 0;
      replayed = Number(frame.afterSeq ?? 0);
      if (resumeHint === 'cursor marker' && replayed > 0) {
        const gap = { fromSeq: replayed, toSeq: replayed };
        send({ ...screen, t: 'term.gap', ...gap });
        open(gap);
      } else open(resumeHint === 'gap flag');
    } else if (frame.t === 'term.ctl' && frame.action === 'acquire') {
      const decide = (state: string) => send({ t: 'term.ctl.state', ch, sid, ...identity, state, ...(state === 'granted' ? { epoch: ++epoch } : {}) });
      if (says.control === 'later') replyToAcquire = decide;
      else decide(says.control);
    } else if (frame.t === 'term.in') {
      const taken = takes(frame.dataB64);
      if (taken) typed += Buffer.from(String(frame.dataB64), 'base64').toString();
      const acknowledge = () => send({ t: 'term.in.ack', ch, inSeq: frame.inSeq,
        ...(taken ? { result: says.key } : { result: 'refused', reason: 'channel-not-ready' }) });
      if (holdReturn && frame.dataB64 === 'DQ==') acknowledgeReturn = acknowledge;
      else acknowledge();
    } else if (frame.t === 'term.in.sync') send({ t: 'term.in.synced', ch, sid, epoch: frame.epoch, syncedThroughInSeq: frame.lastAckedInSeq, evicted: false });
    else if (frame.t === 'x-phone' && phone) {
      const body = frame.body as PhoneRequest;
      void phone(body).then((reply) => { if (reply) send({ t: 'x-phone-result', ch: 0, q: frame.q, body: { op: body.op, ...reply } }); });
    } else if (frame.t === 'x-sx-watch') { watch = frame; tell(); }
    else if (frame.t === 'x-sx-options') tellFiles();
    else if (frame.t === 'x-sx-file' && frame.kind === 'piece') {
      const { upload } = frame;
      if (fileRefusal) send({ t: 'x-sx-file', ch, upload, kind: 'refused', reason: fileRefusal });
      else {
        const next = Number(frame.n) + 1;
        send({ t: 'x-sx-file', ch, upload, kind: 'got', next });
        if (next === frame.of) send({ t: 'x-sx-file', ch, upload, kind: 'kept', file: 'A'.repeat(22), name: 'notes.txt' });
      }
    }
  };
  socket.on('message', (data) => {
    for (const frame of decoder.push(new Uint8Array(data as Buffer))) { received.push(frame); answer(frame); }
  });
  const first = await received.next(expected);
  return Object.assign(received, {
    first,
    closed,
    holdReturn() {
      holdReturn = true;
      return () => {
        assert.ok(acknowledgeReturn);
        acknowledgeReturn();
        acknowledgeReturn = undefined;
        holdReturn = false;
      };
    },
    acknowledge: (killId: unknown) => send({ t: 'bye', ch: 0, reason: 'killed', killId }),
    list,
    summary(sid: string, model?: string) {
      send({ t: 'x-sx-summary', ch: 0, sid, shareRevision: workspace.shareRevision,
        name: workspace.name, state: 'idle', lastLine: '', ...(model && { model }) });
    },
    onResume(hint: typeof resumeHint) { resumeHint = hint; },
    recheck() { send({ t: 'cat.delta', ch: 1, catSeq: ++catSeq, nodeId, upserts: [], removes: [] }); },
    says,
    files(offer: boolean) {
      offeredFiles = offer ? { types: ['image', 'pdf', 'text', 'office'], maxFiles: 4, maxBytes: 10 * 1024 * 1024 } : undefined;
      fileRevision++;
      tellFiles();
    },
    refuseUpload(reason?: string) { fileRefusal = reason; },
    grant: () => replyToAcquire('granted'),
    replyToAcquire: (state: 'granted' | 'refused-held') => replyToAcquire(state),
    /** Everything that was typed in its terminals, also what `next` went past. */
    typed: () => typed,
    /** A page opens a terminal, and its program can write: the site ends the link of a workstation that writes before its first credit. */
    async opening() {
      const request = await received.next('term.open');
      await received.next('credit', (credit) => credit.ch === request.ch);
      return request;
    },
    /** What the program of the open terminal writes. The page has shown it once its credit is past this count, on this channel. */
    output,
    /** The program of this session writes this before the page opens its terminal: each opening gets it again, from the first record. */
    keep(sid: string, texts: readonly string[]) { kept[sid] = texts; written[sid] = texts.length; },
    /** Sends it to the open terminal, up to this record. `ends`: with the end of this one, whose last part gets lost otherwise. */
    replay(through: number, ends = true) {
      const texts = kept[String(screen.sid)];
      let last = { ch: screen.ch, count: brought };
      while (replayed < through) last = record(++replayed, texts[replayed - 1], ends || replayed < through);
      return last;
    },
    /** The next records of the program are gone before they leave. The terminal opens again, with the `rest` that is left of it. */
    lose(records: number, rest: string) {
      const sid = String(screen.sid);
      const fromSeq = written[sid] + 1;
      send({ t: 'term.gap', ch: screen.ch, fromSeq, toSeq: written[sid] += records });
      open(true);
      return output(rest);
    },
    /** They are gone too, and its keys are closed. It says so with `tell`, once its program is quiet. The whole `screen` ends it. */
    repair(records: number, kind: 'recent' | 'older') {
      const sid = String(screen.sid);
      repairs = kind;
      return {
        tell() {
          const fromSeq = written[sid] + 1;
          send({ t: 'term.gap', ch: screen.ch, fromSeq, toSeq: written[sid] += records });
          open(true, 1);
        },
        screen(text: string) { repairs = undefined; return output(text); },
      };
    },
    /** The chat of the session is shared from now on, with what is already written in it. */
    share(written: readonly ChatEvent[]) { told = [...written]; story = teller(); tell(); },
    /** Its conversation goes on. */
    goOn(more: readonly ChatEvent[]) { told.push(...more); story!.tell(); },
    /** Who reads it again from the start does not get its last events, until it goes on with them. */
    withhold: (count: number) => told.splice(-count),
    /** It opens no terminal any more, for this reason; without one it opens them again. */
    refuse(code?: string) { refusal = code; },
    /** This session is not shared any more. */
    withdraw(sid: string) { send({ t: 'cat.delta', ch: 1, catSeq: ++catSeq, nodeId, upserts: [], removes: [sid] }); },
    /** Someone on the workstation takes the control back. */
    takeBack() { send({ ...screen, ...identity, t: 'term.ctl.state', state: 'taken-back', epoch }); },
    /** Its link breaks. */
    drop() { socket.terminate(); },
  });
}

/** One browser tab with `sid` open for observation, ready to ask for control. */
export async function tab(t: TestContext, live: LiveRuntime, sid: string) {
  const socket = new WebSocket(`ws://127.0.0.1:${live.publicPort}/ws/v1`, { headers: live.headers() });
  t.after(() => socket.terminate());
  const received = inbox(`the tab on ${sid}`);
  socket.on('message', (data) => received.push(JSON.parse(String(data)) as Wire));
  await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
  let seq = 0;
  const send = (frame: Wire) => socket.send(JSON.stringify({ v: 1, s: ++seq, ...frame }));
  send({ t: 'credit', ch: 1, receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131_072 });
  await received.next('cat.snapshot.end');
  const observe = (ch: number) => send({ t: 'term.open', ch, sid, nodeId: live.config.nodeId,
    mode: 'observe', afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24 });
  observe(2);
  const opened = await received.next('term.opened');
  const acquire = () => {
    send({ t: 'term.ctl', ch: 2, sid, ...identity, action: 'acquire' });
  };
  return {
    received,
    closed: () => socket.readyState === WebSocket.CLOSED,
    opened,
    observe,
    credit() {
      send({ t: 'credit', ch: 2, receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131_072 });
    },
    stop() { send({ t: 'term.stop', ch: 2, sid, ...identity, confirm: 'terminate-cli' }); },
    acquire,
    type(epoch: number, inSeq: number) {
      send({ t: 'term.in', ch: 2, sid, ...identity, epoch, inSeq, ackThrough: 0, origin: 'user', dataB64: 'YQ==' });
    },
    /** Asks for control once and answers the broker's verdict: the sign-in session alone authorizes it. */
    async acquireGranted() {
      acquire();
      const grant = await received.next('term.ctl.state');
      assert.equal(grant.state, 'granted', JSON.stringify(grant));
      return grant;
    },
  };
}
