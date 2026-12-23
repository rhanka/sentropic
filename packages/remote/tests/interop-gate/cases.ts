// Each phase runs on a fresh candidate. Inspect the v2 handshake on the actual wire.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Tier } from '../browser-gate/tier.ts';
import { SiteBrowser } from './browser.ts';
import type { Workstation, WorkstationOptions } from './h2a-workstation.ts';
import { ownerKill, ownerSession, ownerSignIn } from './site.ts';
import type { WireRecord } from './wire-tap.ts';

export interface Context {
  readonly tier: Tier;
  dial(options?: WorkstationOptions): Promise<Workstation>;
  /** Asks the gate script to stop the candidate with SIGTERM. */
  stopCandidate(): void;
}
export interface InteropCase { readonly id: string; readonly phase: string; run(context: Context): Promise<void> }

const pending = new Set(['idle', 'connecting', 'syncing']);

async function until(limitMs: number, probe: () => boolean): Promise<boolean> {
  for (const started = Date.now(); Date.now() - started < limitMs; await sleep(20)) if (probe()) return true;
  return probe();
}

function ending({ tap, status }: { tap: Workstation['tap']; status: { state: string; reason?: string } }): string {
  const last = tap.last('broker');
  const record = last === undefined ? 'nothing' : `${last.t}${last.code === undefined ? '' : ` ${last.code}`}${last.kind === undefined ? '' : ` ${last.kind}`}`;
  return `h2a ${status.state}/${status.reason} after broker ${record}`;
}

/** Dials and waits until h2a itself reports the link `ready`. */
async function serve(context: Context, options?: WorkstationOptions): Promise<Workstation> {
  const workstation = await context.dial(options);
  await until(15_000, () => { const { state } = workstation.status(); return state === 'ready' || !pending.has(state); });
  const status = workstation.status();
  if (status.state !== 'ready') throw new Error(`no link: ${ending({ tap: workstation.tap, status })}`);
  return workstation;
}

const ready = async (context: Context) => (await serve(context)).tap.last('broker', 'ready')!;

// The authority window is 6 s and the broker renews it every 2 s, so a link that
// serves for 20 s lives on renewals; 15 s is the ping interval of both sides.
async function renews(_context: Context, workstation: Workstation): Promise<void> {
  const { tap } = workstation;
  const initial = tap.last('broker', 'ready')!;
  const first = initial.authorityExpiresAtMs as number;
  await until(20_000, () => workstation.status().state !== 'ready');
  const status = workstation.status();
  if (status.state !== 'ready') throw new Error(`the link ended before 20 s: ${ending({ tap, status })}`);
  assert.equal(tap.count('broker', 'hello'), 1, 'the trunk reconnected');
  const renewals = tap.events.filter(({ record }) => record.t === 'authority.renew').map(({ record }) => {
    for (const field of ['bootId', 'trunkId', 'brokerGeneration', 'stateGeneration']) {
      assert.equal(record[field], initial[field], field);
    }
    return record.authorityExpiresAtMs as number;
  });
  if (!renewals.every((value, index) => value > (renewals[index - 1] ?? first))) throw new Error('a renewal did not advance the deadline');
  if (renewals.length < 5 || Date.now() <= first) throw new Error(`only ${renewals.length} renewals in 20 s`);
  for (const [from, t] of [['broker', 'ping'], ['h2a', 'pong'], ['h2a', 'ping'], ['broker', 'pong']] as const) {
    if (tap.count(from, t) === 0) throw new Error(`no ${t} from ${from} in 20 s`);
  }
}

async function kills(context: Context, workstation: Workstation): Promise<void> {
  const answer = await ownerKill(context.tier);
  await until(3_000, () => workstation.status().state !== 'ready');
  const status = workstation.status();
  if (!answer.fenced || !answer.persisted || !answer.workstationAcked || status.state !== 'killed') {
    const sent = ['kill', 'bye'].map((t) => `${t} ${workstation.tap.events.some(({ record }) => record.t === t) ? 'on' : 'absent from'} the wire`);
    throw new Error(`the route answered fenced ${answer.fenced}, persisted ${answer.persisted}, workstationAcked ${answer.workstationAcked}; ${sent.join(', ')}; `
      + `h2a ${status.state}/${status.reason}`);
  }
}

// This row hands h2a a `kill` record on a live link and reads the
// acknowledgement it returns; the owner-kill route itself is the kill cases.
async function acknowledges(context: Context): Promise<void> {
  const { tap } = await serve(context);
  const killId = randomBytes(16).toString('base64url');
  tap.inject({ t: 'kill', killId, reason: 'owner-kill' });
  await until(3_000, () => tap.count('h2a', 'bye') > 0);
  const bye = tap.last('h2a', 'bye');
  if (bye?.reason !== 'killed' || bye.killId !== killId) {
    throw new Error(`h2a answered kill with ${bye === undefined ? 'nothing' : `bye, reason ${bye.reason}, killId ${bye.killId === undefined ? 'absent' : 'different'}`}`);
  }
}

// The record of trunk-v1.ts, handed to h2a on a live link.
async function readsExpiryNotice(context: Context): Promise<void> {
  const workstation = await serve(context);
  workstation.tap.inject({ t: 'enrol.lifecycle', kind: 'hard-expired', hardExpiresAt: new Date().toISOString() });
  await until(2_000, () => workstation.status().state !== 'ready');
  const status = workstation.status();
  assert.equal(status.state, 'hard-expired', ending({ tap: workstation.tap, status }));
}

// The local timer can win the race. Also exercise the broker notice first.
async function expires(context: Context, options?: WorkstationOptions): Promise<void> {
  const workstation = await serve(context, options);
  const { tap } = workstation;
  const hard = new Date(tap.last('broker', 'ready')!.hardExpiresAt as string).getTime();
  await until(hard - Date.now() + 5_000, () => workstation.status().state !== 'ready' && tap.closeCode !== undefined);
  const status = workstation.status();
  const notice = tap.last('broker', 'enrol.lifecycle');
  if (status.state === 'ready') throw new Error('h2a still serves 5 s after the hard expiry');
  console.log(`hard expiry: notice ${notice === undefined ? 'absent from' : 'on'} the wire, close ${tap.closeCode}, ${ending({ tap, status })}`);
  if (options?.noticeFirst) {
    assert.equal(status.state, 'hard-expired', ending({ tap, status }));
    assert.equal(notice?.kind, 'hard-expired');
    assert.equal(notice?.hardExpiresAt, tap.last('broker', 'ready')!.hardExpiresAt);
    assert.equal(tap.closeCode, 1008);
  }
  if (status.reason === 'invalid-record') throw new Error(ending({ tap, status }));
}

async function stops(context: Context, workstation: Workstation): Promise<void> {
  const report = await workstation.drain();
  assert.ok(report?.drained, JSON.stringify(report));
  assert.equal(report.byeFlushed, true);
  await until(5_000, () => workstation.tap.closeCode !== undefined);
  if (workstation.tap.count('h2a', 'bye') !== 1) throw new Error('h2a left without bye');
  if (workstation.tap.closeCode !== 1000) throw new Error(`the link closed with ${workstation.tap.closeCode}, not 1000`);
  if (workstation.status().state !== 'stopped') throw new Error(`h2a ${workstation.status().state} after stop`);
  // No duplicate custody is latched: the same workstation comes straight back.
  await serve(context);
}

async function drains(context: Context, workstation: Workstation): Promise<void> {
  context.stopCandidate();
  await until(30_000, () => workstation.tap.closeCode !== undefined);
  const status = workstation.status();
  if (workstation.tap.closeCode !== 1000 && workstation.tap.closeCode !== 1001) throw new Error(`the drain closed the link with ${workstation.tap.closeCode}`);
  // h2a keeps dialling: the next candidate finds its workstation back.
  if (status.state !== 'disconnected' && status.state !== 'connecting') throw new Error(`h2a will not come back: ${status.state}/${status.reason}`);
}

// B1 uses a signed-in page, so the broker allocates every trunk channel and
// captures its identity from h2a's catalogue. Wait for that exact snapshot,
// since an empty or offline snapshot may precede it on a new socket.
async function catalogue(browser: SiteBrowser) {
  browser.send({ t: 'credit', ch: 1, receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131_072 });
  const part = await browser.wait((record) => record.t === 'cat.snapshot.part');
  await browser.wait((record) => record.t === 'cat.snapshot.end' && record.snapId === part.snapId);
  const [row] = part.rows as WireRecord[];
  const { sid, generation, incarnation, shareRevision } = row;
  assert.equal(row.operable, true);
  assert.equal(typeof generation, 'string');
  assert.match(generation as string, /^[0-9a-f-]{36}$/u);
  assert.ok(sid && incarnation && shareRevision, 'incomplete shared terminal identity');
  return { nodeId: part.nodeId, sid, generation, incarnation, shareRevision };
}

function open(browser: SiteBrowser, { nodeId, sid }: Awaited<ReturnType<typeof catalogue>>) {
  browser.send({ t: 'term.open', ch: 2, nodeId, sid, mode: 'observe', afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24 });
  // The page grants its window with the open: h2a answers for a terminal with output only once it has credit.
  browser.send({ t: 'credit', ch: 2, receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131_072 });
}

function checkForward(workstation: Workstation, identity: Awaited<ReturnType<typeof catalogue>>) {
  const forwarded = workstation.tap.last('broker', 'term.open');
  assert.ok(forwarded, 'the broker did not forward the page open');
  const { sid, generation, incarnation, shareRevision } = forwarded;
  assert.deepEqual({ nodeId: workstation.tap.last('h2a', 'auth')!.nodeId, sid, generation, incarnation, shareRevision }, identity);
  return forwarded.ch;
}

// Repeat lifecycle cases with a real page observing a shared terminal, so the
// workstation has a live channel to maintain or tear down during the transition.
function lifecycle(exercise: (context: Context, workstation: Workstation) => Promise<void>, shared = false) {
  return async (context: Context) => {
    if (!shared) return exercise(context, await serve(context));
    const workstation = await serve(context, { terminal: 'available' });
    const page = await SiteBrowser.attach(context.tier);
    try {
      const identity = await catalogue(page);
      open(page, identity);
      const answer = await page.wait((record) => record.t === 'term.opened' || record.t === 'err');
      assert.equal(answer.t, 'term.opened', String(answer.code));
      assert.equal(answer.generation, identity.generation);
      assert.equal(workstation.tap.last('h2a', 'term.opened')?.ch, checkForward(workstation, identity));
      await exercise(context, workstation);
      if (workstation.status().state === 'ready') {
        assert.equal(page.closeCode, undefined);
        assert.equal(workstation.tap.count('broker', 'term.close'), 0);
      }
    } finally {
      page.close();
    }
  };
}

async function errBeforeOpened(context: Context): Promise<void> {
  const workstation = await serve(context, { terminal: 'unavailable' });
  const { tap } = workstation;
  const browser = await SiteBrowser.attach(context.tier);
  try {
    const identity = await catalogue(browser);
    open(browser, identity);
    const relayed = await browser.wait((record) => record.t === 'err' || record.t === 'term.opened');
    const trunkCh = checkForward(workstation, identity);
    assert.equal(tap.last('h2a', 'err')?.ch, trunkCh, 'the workstation refused the broker-allocated channel');
    assert.equal(tap.count('h2a', 'term.opened'), 0);
    assert.deepEqual([relayed.t, relayed.ch, relayed.code], ['err', 2, 'not-available']);
    // A fresh authority renewal on this same trunk proves the broker still serves it.
    const before = tap.count('broker', 'authority.renew');
    assert.ok(await until(5_000, () => tap.count('broker', 'authority.renew') > before), 'no renewal after channel refusal');
    assert.equal(tap.count('broker', 'term.close'), 0, 'no close echoed to a retired channel');
    assert.equal(tap.count('broker', 'hello'), 1, 'the trunk reconnected');
    assert.equal(workstation.status().state, 'ready');
    assert.equal(tap.closeCode, undefined);
  } finally {
    browser.close();
  }
}

// The page reconnects with its original site cookie and resumes the observed
// terminal. The broker must open a new mapping with the old opaque identity.
async function resumeGeneration(context: Context): Promise<void> {
  const workstation = await serve(context, { terminal: 'available' });
  const { tap } = workstation;
  const cookie = await ownerSignIn(context.tier);
  const first = await SiteBrowser.attach(context.tier, cookie);
  const observe = async (page: SiteBrowser, identity: Awaited<ReturnType<typeof catalogue>>) => {
    const answer = await page.wait((record) => record.t === 'term.opened' || record.t === 'err');
    const ch = checkForward(workstation, identity);
    assert.equal(answer.t, 'term.opened', `page open failed: ${answer.code}`);
    const opened = tap.last('h2a', 'term.opened');
    assert.equal(opened?.ch, ch);
    for (const field of ['sid', 'generation', 'incarnation'] as const) {
      assert.equal(opened?.[field], identity[field]);
      assert.equal(answer[field], identity[field]);
    }
    return { ch, answer };
  };
  let page = first;
  try {
    const identity = await catalogue(first);
    open(first, identity);
    const { ch, answer } = await observe(first, identity);
    first.close();
    assert.ok(await until(2_000, () => tap.count('broker', 'watch.stop') === 1), 'the first page did not disconnect');
    assert.equal(tap.last('broker', 'term.close')?.ch, ch);
    page = await SiteBrowser.attach(context.tier, cookie);
    assert.deepEqual(await catalogue(page), identity);
    page.send({
      t: 'resume', ch: 2, nodeId: identity.nodeId, sid: answer.sid, generation: answer.generation,
      incarnation: answer.incarnation, afterSeq: answer.latestSeq, receivedSegBytes: 0, epoch: null, lastAckedInSeq: 0,
    });
    const resumed = await observe(page, identity);
    assert.notEqual(resumed.ch, ch);
    assert.equal(tap.last('broker', 'term.open')?.afterSeq, answer.latestSeq);
    assert.equal(tap.count('broker', 'term.open'), 2);
    assert.equal(tap.count('h2a', 'term.opened'), 2);
    assert.equal(tap.count('broker', 'hello'), 1);
  } finally {
    page.close();
  }
}

// The usual share: a terminal that already has output. With `cut`, a first page
// leaves while its open is still unanswered, then the next one gets everything.
function opensFilled(cut: boolean) {
  return async (context: Context): Promise<void> => {
    const workstation = await serve(context, { terminal: 'available' });
    const { tap, terminal } = workstation;
    const screen = terminal.fill(78);
    const cookie = await ownerSignIn(context.tier);
    let page = await SiteBrowser.attach(context.tier, cookie);
    try {
      let identity = await catalogue(page);
      if (cut) {
        open(page, identity);
        assert.ok(await until(2_000, () => tap.count('broker', 'term.open') === 1), 'the open never reached h2a');
        page.close();
        assert.ok(await until(2_000, () => tap.count('broker', 'term.close') === 1), 'the cut open was not retired');
        page = await SiteBrowser.attach(context.tier, cookie);
        identity = await catalogue(page);
      }
      open(page, identity);
      const answer = await page.wait((record) => record.t === 'term.opened' || record.t === 'err');
      assert.deepEqual([answer.t, answer.latestSeq], ['term.opened', 78]);
      const ch = checkForward(workstation, identity);
      const shown = () => page.received.filter((record) => record.t === 'term.out')
        .map((record) => Buffer.from(record.dataB64 as string, 'base64').toString()).join('');
      assert.ok(await until(5_000, () => shown().length >= screen.length), `the page got ${shown().length} of ${screen.length} characters`);
      assert.equal(shown(), screen);
      assert.equal(tap.last('h2a', 'term.opened')?.ch, ch);
      assert.equal(tap.count('broker', 'hello'), 1, 'the trunk reconnected');
      assert.equal(page.closeCode, undefined);
    } finally {
      page.close();
    }
  };
}

// A person drives the terminal from a signed-in page: no control before the
// passkey step, every key reaches the terminal once it is confirmed, and none
// after the release. The checks read the terminal itself, below h2a.
async function controlsInput(context: Context): Promise<void> {
  const workstation = await serve(context, { terminal: 'available', clockErrorMs: 100 });
  const { tap, terminal } = workstation;
  const owner = await ownerSession(context.tier);
  const page = await SiteBrowser.attach(context.tier, owner.cookie);
  try {
    const identity = await catalogue(page);
    open(page, identity);
    const opened = await page.wait((record) => record.t === 'term.opened' || record.t === 'err');
    assert.equal(opened.t, 'term.opened', `page open failed: ${opened.code}`);
    checkForward(workstation, identity);

    const { sid, generation, incarnation } = identity;
    assert.deepEqual([opened.ch, opened.sid, opened.generation, opened.incarnation], [2, sid, generation, incarnation]);
    // An error carries only the channel; a state also names the terminal, and its epoch once there is a lease.
    const control = async (fields: WireRecord) => await page.ask({ t: 'term.ctl', ch: 2, sid, generation, incarnation, ...fields },
      (record) => record.ch === 2 && (record.t === 'err' || (record.t === 'term.ctl.state' && record.sid === sid
        && record.generation === generation && record.incarnation === incarnation
        && (fields.epoch === undefined || record.epoch === fields.epoch))));
    const key = async (epoch: unknown, inSeq: number, ackThrough: number, text: string) => {
      const dataB64 = Buffer.from(text).toString('base64');
      const { result, reason } = await page.ask(
        { t: 'term.in', ch: 2, sid, generation, incarnation, epoch, inSeq, ackThrough, origin: 'user', dataB64 },
        (record) => record.t === 'term.in.ack' && record.ch === 2 && record.inSeq === inSeq);
      return reason === undefined ? result : `${result} ${reason}`;
    };
    // h2a reads the trunk in order: its answer to the next ping of the broker follows
    // everything forwarded before that ping. The ping is the broker's own (every 15 s):
    // an injected one takes the sequence number of the next record, and h2a then leaves.
    const processed = async () => {
      const before = tap.count('broker', 'ping');
      assert.ok(await until(20_000, () => tap.count('broker', 'ping') > before && tap.count('h2a', 'pong') >= tap.count('broker', 'ping')),
        'h2a did not answer the next ping');
    };
    const input = () => [tap.count('broker', 'term.in'), tap.count('h2a', 'term.in.ack'), terminal.writes.length];

    const asked = await control({ action: 'acquire' });
    assert.deepEqual([asked.state, asked.reason], ['refused-step-up-required', 'step-up-required']);
    const retry = { action: 'acquire', acquireChallengeId: asked.acquireChallengeId };
    assert.equal((await control(retry)).state, 'step-up-pending', 'control without the passkey step');
    assert.equal(await key(1, 1, 0, 'x'), 'refused stale-epoch', 'typing without control');
    await processed();
    assert.deepEqual([tap.count('broker', 'term.ctl'), tap.count('h2a', 'term.ctl.state'), terminal.acquired], [0, 0, 0]);
    assert.deepEqual(input(), [0, 0, 0], 'h2a received input before the passkey step');

    await owner.stepUp(asked.startTicket as string);
    const granted = await control(retry);
    assert.equal(granted.state, 'granted', `after the passkey step: ${granted.state ?? granted.code} ${granted.reason ?? ''}, h2a answered ${tap.last('h2a', 'err')?.code}`);
    assert.equal(typeof granted.epoch, 'number');
    assert.deepEqual([terminal.held, terminal.acquired, terminal.writes], [true, 1, []]);

    // The page sends one record per key and does not wait for the previous answer.
    const line = 'echo "déjà vu" | wc -c';
    const keys = [...line];
    const answers = await Promise.all(keys.map(async (text, index) => await key(granted.epoch, index + 1, 0, text)));
    assert.deepEqual([...new Set(answers)], ['applied']);
    const from = page.received.length;
    assert.equal(await key(granted.epoch, keys.length + 1, keys.length, '\r'), 'applied');
    assert.deepEqual(terminal.writes, [...keys, '\r'], 'the terminal received other bytes');
    const reply = await page.waitFrom(from, (record) => record.t === 'term.out' && record.ch === 2
      && record.sid === sid && record.incarnation === incarnation);
    assert.equal(Buffer.from(reply.dataB64 as string, 'base64').toString(), `\r\nheard: ${line}\r\n`);

    assert.equal((await control({ action: 'release', epoch: granted.epoch })).state, 'released');
    assert.ok(await until(2_000, () => !terminal.held), 'h2a kept the lease after the release');
    assert.equal(await key(granted.epoch, keys.length + 2, keys.length + 1, 'rm\r'), 'refused stale-epoch', 'typing after the release');
    await processed();
    const typed = keys.length + 1;
    assert.deepEqual(input(), [typed, typed, typed], 'h2a received input after the release');
    assert.equal(terminal.acquired, 1);
    assert.equal(workstation.status().state, 'ready');
    assert.equal(page.closeCode, undefined);
  } finally {
    page.close();
  }
}

// The overlap probe requires the exact probeId in the answer.
async function echoesProbeId(context: Context): Promise<void> {
  const { tap } = await serve(context);
  const probeId = randomBytes(8).toString('base64url');
  const before = tap.count('h2a', 'pong');
  tap.inject({ t: 'ping', at: Date.now(), probeId });
  await until(3_000, () => tap.count('h2a', 'pong') > before);
  const pong = tap.last('h2a', 'pong');
  const answer = pong === undefined || tap.count('h2a', 'pong') === before ? 'nothing' : pong.probeId === undefined ? 'pong, probeId absent' : pong.probeId === probeId ? 'pong, probeId echoed' : 'pong, probeId different';
  if (answer !== 'pong, probeId echoed') throw new Error(`h2a answered the probe with ${answer}`);
}

export const cases: readonly InteropCase[] = [
  { id: 'row-1-protocol-revision', phase: 'link', run: async (context) => {
    const { tap } = await serve(context);
    assert.deepEqual(tap.last('broker', 'hello')?.protocolVersions, [1, 2]);
    assert.deepEqual(tap.last('h2a', 'auth')?.protocolVersions, [1, 2]);
  } },
  { id: 'row-2-ready-boot-id', phase: 'link', run: async (context) =>
    assert.match((await ready(context)).bootId as string, /^[0-9a-f]{32}$/u) },
  { id: 'row-3-ready-trunk-id', phase: 'link', run: async (context) =>
    assert.match((await ready(context)).trunkId as string, /^[A-Za-z0-9_-]{22}$/u) },
  { id: 'row-4-ready-hard-expires-at', phase: 'link', run: async (context) => {
    const { hardExpiresAt } = await ready(context);
    assert.equal(hardExpiresAt, new Date(hardExpiresAt as string).toISOString());
  } },
  { id: 'scenario-handshake-ready', phase: 'link', run: async (context) => { await serve(context); } },
  { id: 'scenario-heartbeat-renewal', phase: 'link', run: lifecycle(renews) },
  { id: 'scenario-workstation-stop', phase: 'link', run: lifecycle(stops) },
  { id: 'shared-heartbeat-renewal', phase: 'link', run: lifecycle(renews, true) },
  { id: 'shared-workstation-stop', phase: 'link', run: lifecycle(stops, true) },
  { id: 'row-5-bye-kill-id', phase: 'link', run: acknowledges },
  { id: 'row-6-hard-expiry-record', phase: 'link', run: readsExpiryNotice },
  { id: 'scenario-kill-acknowledged', phase: 'kill', run: lifecycle(kills) },
  { id: 'shared-kill-acknowledged', phase: 'kill-shared', run: lifecycle(kills, true) },
  { id: 'broker-hard-expiry-notice', phase: 'expiry-notice', run: (context) => expires(context, { noticeFirst: true }) },
  { id: 'scenario-hard-expiry-notice', phase: 'expiry', run: expires },
  { id: 'scenario-broker-drain', phase: 'drain', run: lifecycle(drains) },
  { id: 'shared-broker-drain', phase: 'drain-shared', run: lifecycle(drains, true) },
  // Cond5 B1 (amendment 14).
  { id: 'b1-err-before-term-opened', phase: 'link', run: errBeforeOpened },
  { id: 'b1-probe-pong-echoes-probe-id', phase: 'link', run: echoesProbeId },
  { id: 'b1-string-generation-resume', phase: 'link', run: resumeGeneration },
  { id: 'filled-terminal-open', phase: 'link', run: opensFilled(false) },
  { id: 'filled-terminal-cut-open', phase: 'link', run: opensFilled(true) },
  { id: 'shared-control-input', phase: 'link', run: controlsInput },
];
