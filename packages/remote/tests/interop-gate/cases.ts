// The cases of the interoperability gate, grouped by life of the candidate.
//
//   row-N       one row of the h2a audit of activation condition (5), with every
//               other row lifted: the case fails on that row alone;
//   scenario-*  the real exchange, no lift: what must pass once the rows are ruled;
//   lifted-*    the same exchange with the rows lifted: no other mismatch hides
//               behind them.
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Tier } from '../browser-gate/tier.ts';
import { SiteBrowser } from './browser.ts';
import type { Terminal, Workstation } from './h2a-workstation.ts';
import { ownerKill } from './site.ts';
import { rowLifts } from './wire-tap.ts';
import type { LiftName, WireRecord } from './wire-tap.ts';

export interface Context {
  readonly tier: Tier;
  /** Dials with these lifts; the gate stops the workstation after the case. */
  dial(lifts: readonly LiftName[], terminal?: Terminal): Promise<Workstation>;
  /** Asks the gate script to stop the candidate with SIGTERM. */
  stopCandidate(): void;
}
export interface InteropCase { readonly id: string; readonly phase: string; run(context: Context): Promise<void> }

const pending = new Set(['idle', 'connecting', 'syncing']);
const protocolVersionsOf = (record: WireRecord | undefined) => JSON.stringify(record?.protocolVersions);
const without = (lift: LiftName) => rowLifts.filter((name) => name !== lift);

/** The format of an identifier or deadline, so the error on record is exact without its random value. */
export function formatOf(value: unknown): string {
  if (typeof value === 'number') return 'a number';
  if (typeof value !== 'string') return typeof value;
  if (/^(?:0|[1-9][0-9]*)$/u.test(value)) return 'a canonical decimal string';
  if (/^[0-9a-f]{32}$/u.test(value)) return '32 hexadecimal characters';
  if (/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/u.test(value)) return 'an ISO 8601 string';
  return /^[A-Za-z0-9_-]+$/u.test(value) ? `${value.length} base64url characters` : 'another string';
}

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
async function serve(context: Context, lifts: readonly LiftName[], terminal?: Terminal): Promise<Workstation> {
  const workstation = await context.dial(lifts, terminal);
  await until(15_000, () => { const { state } = workstation.status(); return state === 'ready' || !pending.has(state); });
  const status = workstation.status();
  if (status.state !== 'ready') throw new Error(`no link: ${ending({ tap: workstation.tap, status })}`);
  return workstation;
}

async function row(context: Context, lift: LiftName, detail: (workstation: Workstation) => string): Promise<void> {
  let dialled: Workstation | undefined;
  const observed: Context = { ...context, dial: async (lifts) => (dialled = await context.dial(lifts)) };
  await serve(observed, without(lift)).catch((error: Error) => { throw new Error(`${error.message}; ${detail(dialled!)}`); });
}

// The authority window is 6 s and the broker renews it every 2 s, so a link that
// serves for 20 s lives on renewals; 15 s is the ping interval of both sides.
async function renews(context: Context, lifts: readonly LiftName[]): Promise<void> {
  const workstation = await serve(context, lifts);
  const { tap } = workstation;
  const first = tap.last('broker', 'ready')!.authorityExpiresAtMs as number;
  await until(20_000, () => workstation.status().state !== 'ready');
  const status = workstation.status();
  if (status.state !== 'ready') throw new Error(`the link ended before 20 s: ${ending({ tap, status })}`);
  const renewals = tap.events.filter(({ record }) => record.t === 'authority.renew').map(({ record }) => record.authorityExpiresAtMs as number);
  if (!renewals.every((value, index) => value > (renewals[index - 1] ?? first))) throw new Error('a renewal did not advance the deadline');
  if (renewals.length < 5 || Date.now() <= first) throw new Error(`only ${renewals.length} renewals in 20 s`);
  for (const [from, t] of [['broker', 'ping'], ['h2a', 'pong'], ['h2a', 'ping'], ['broker', 'pong']] as const) {
    if (tap.count(from, t) === 0) throw new Error(`no ${t} from ${from} in 20 s`);
  }
}

async function kills(context: Context, lifts: readonly LiftName[]): Promise<void> {
  const workstation = await serve(context, lifts);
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
  const { tap } = await serve(context, without('bye-kill-id'));
  const killId = randomBytes(16).toString('base64url');
  tap.inject({ t: 'kill', killId, reason: 'owner-kill' });
  await until(3_000, () => tap.count('h2a', 'bye') > 0);
  const bye = tap.last('h2a', 'bye');
  if (bye?.reason !== 'killed' || bye.killId !== killId) {
    throw new Error(`h2a answered kill with ${bye === undefined ? 'nothing' : `bye, reason ${bye.reason}, killId ${bye.killId === undefined ? 'absent' : 'different'}`}`);
  }
}

// The record of trunk-v1-static.ts, handed to h2a on a live link.
async function readsExpiryNotice(context: Context): Promise<void> {
  const workstation = await serve(context, rowLifts);
  workstation.tap.inject({ t: 'enrol.lifecycle', kind: 'hard-expired', hardExpiresAt: new Date().toISOString() });
  await until(2_000, () => workstation.status().state !== 'ready');
  const status = workstation.status();
  if (status.reason === 'invalid-record') throw new Error(ending({ tap: workstation.tap, status }));
}

// Without the slack h2a may end the link on its own deadline, a moment before the
// notice: that is a clean end too. With the slack the notice itself must be read.
async function expires(context: Context, lifts: readonly LiftName[]): Promise<void> {
  const workstation = await serve(context, lifts);
  const { tap } = workstation;
  const hard = new Date(tap.last('broker', 'ready')!.hardExpiresAt as string | number).getTime();
  await until(hard - Date.now() + 5_000, () => workstation.status().state !== 'ready' && tap.closeCode !== undefined);
  const status = workstation.status();
  const notice = tap.last('broker', 'enrol.lifecycle');
  if (status.state === 'ready') throw new Error('h2a still serves 5 s after the hard expiry');
  console.log(`hard expiry: notice ${notice === undefined ? 'absent from' : 'on'} the wire, close ${tap.closeCode}, ${ending({ tap, status })}`);
  const mustRead = lifts.includes('deadline-slack');
  // With the slack, the notice and its single 1008 close are deterministic;
  // what remains is row 6: h2a rejects the record's format.
  if (mustRead && notice === undefined) throw new Error('h2a read no hard-expiry notice');
  if (mustRead && tap.closeCode !== 1008) throw new Error(`the hard-expiry close was ${tap.closeCode}, not 1008`);
  if (status.reason === 'invalid-record') throw new Error(ending({ tap, status }));
}

async function stops(context: Context, lifts: readonly LiftName[]): Promise<void> {
  const workstation = await serve(context, lifts);
  workstation.stop();
  await until(5_000, () => workstation.tap.closeCode !== undefined);
  if (workstation.tap.count('h2a', 'bye') !== 1) throw new Error('h2a left without bye');
  if (workstation.tap.closeCode !== 1000) throw new Error(`the link closed with ${workstation.tap.closeCode}, not 1000`);
  if (workstation.status().state !== 'stopped') throw new Error(`h2a ${workstation.status().state} after stop`);
  // No duplicate custody is latched: the same workstation comes straight back.
  await serve(context, lifts);
}

async function drains(context: Context, lifts: readonly LiftName[]): Promise<void> {
  const workstation = await serve(context, lifts);
  context.stopCandidate();
  await until(30_000, () => workstation.tap.closeCode !== undefined);
  const status = workstation.status();
  if (workstation.tap.closeCode !== 1000 && workstation.tap.closeCode !== 1001) throw new Error(`the drain closed the link with ${workstation.tap.closeCode}`);
  // h2a keeps dialling: the next candidate finds its workstation back.
  if (status.state !== 'disconnected' && status.state !== 'connecting') throw new Error(`h2a will not come back: ${status.state}/${status.reason}`);
}

const field = (name: string) => ({ tap }: Workstation) => `ready.${name} is ${formatOf(tap.last('broker', 'ready')?.[name])}`;

// cond5 row 12 (amendment 14): h2a's own `err` before `term.opened` is how a
// locally refused open comes back, and the broker must answer that channel and
// keep the trunk. The open therefore comes from a real page socket through the
// site's browser upgrade: the broker captures the identity, opens the trunk
// channel itself, and only then reads the workstation's `err` on that channel —
// a `term.open` injected toward h2a would name a channel the broker never
// allocated, and the dropped link would be the broker's, not h2a's.
//
// h2a publishes no catalogue in a container that shares no session (no
// `cat.snapshot.part` appears on any trace of this gate), and the broker refuses
// an open it cannot bind to a catalogue row. The workstation's own catalogue is
// therefore handed to the broker from the socket under h2a's connector; every
// broker step under test — ingress, admission, channel allocation, forward, relay,
// teardown — is the production one, and that scaffolding goes away with h2a's
// catalogue-identity release. The trunk is the socket: a broker hello is the first
// record of every connection, so a second one is a reconnect, and the fixed
// messages below keep this case's expected failure exactly matchable.
async function errBeforeOpened(context: Context): Promise<void> {
  const workstation = await serve(context, rowLifts);
  const { tap } = workstation;
  const nodeId = tap.last('h2a', 'auth')!.nodeId as string;
  const sid = 'gate-unshared-session';
  const generation = 'gate-generation';
  const browser = await SiteBrowser.attach(context.tier);
  try {
    browser.send({ t: 'credit', ch: 1, receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131_072 });
    await until(10_000, () => tap.count('broker', 'credit') > 0);
    tap.emit({
      t: 'cat.snapshot.part', ch: 1, catSeq: 1, nodeId, snapId: 'gate', part: 0, rows: [{
        sid, name: 'gate', workspaceLabel: 'gate', cliHost: 'sh', terminalHost: 'h2a',
        workStatus: 'idle', updatedAt: new Date().toISOString(), operable: true, generation, incarnation: 'gate-incarnation',
      }],
    });
    tap.emit({ t: 'cat.snapshot.end', ch: 1, catSeq: 2, nodeId, snapId: 'gate', partCount: 1, totalRows: 1, truncatedRows: 0 });
    await browser.wait((record) => record.t === 'cat.snapshot.end');
    // Counted here: a link replaced before the open is h2a's own churn, not the
    // channel error under test.
    const trunks = tap.count('broker', 'hello');
    browser.send({ t: 'term.open', ch: 2, nodeId, sid, mode: 'observe', afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24 });
    if (!await until(5_000, () => tap.count('broker', 'term.open') > 0)) {
      const seen = browser.received.map((record) => String(record.t)).join(' ');
      throw new Error(`the broker never forwarded the page open: the page saw ${seen === '' ? 'nothing' : seen}`);
    }
    const forwarded = tap.last('broker', 'term.open')!;
    const trunkCh = forwarded.ch as number;
    // Amendment 14's third case, first half: the opaque generation the catalogue
    // published is the value the workstation is asked to serve, verbatim. The
    // resume half needs a `term.opened` this h2a never sends — see the report.
    if (forwarded.generation !== generation) {
      throw new Error(`the broker asked h2a for generation ${formatOf(forwarded.generation)}, not the catalogue's ${formatOf(generation)}`);
    }
    await until(5_000, () => tap.count('h2a', 'err') > 0 || workstation.status().state !== 'ready');
    const err = tap.last('h2a', 'err');
    if (err === undefined || err.ch !== trunkCh) {
      throw new Error(`h2a answered the refused open with ${err === undefined ? 'nothing' : `${String(err.t)} ch ${String(err.ch)}`}`
        + ` for broker channel ${trunkCh}; ${ending({ tap, status: workstation.status() })}`);
    }
    // The relay is the proof that the broker held the channel: h2a's own code
    // reaches the page on the channel it opened, mapped to the browser vocabulary.
    const relayed = await browser.wait((record) => record.t === 'err', 5_000);
    if (relayed.ch !== 2 || relayed.code !== 'not-available') {
      throw new Error(`the page read err ch ${String(relayed.ch)} ${String(relayed.code)}, not its own channel refused`);
    }
    if (tap.count('h2a', 'term.opened') !== 0) throw new Error('h2a opened a terminal its bridge refused');
    await sleep(2_000);
    if (tap.count('broker', 'hello') > trunks) {
      throw new Error('the trunk did not survive the channel error: h2a opened a new one');
    }
    if (workstation.status().state !== 'ready') throw new Error('the trunk was not ready after the channel error');
    if (tap.closeCode !== undefined) throw new Error('the trunk closed after the channel error');
    // The link is still serving: the broker's next ping is answered on it.
    const before = tap.count('h2a', 'pong');
    tap.inject({ t: 'ping', at: Date.now() });
    await until(3_000, () => tap.count('h2a', 'pong') > before);
    if (tap.count('h2a', 'pong') === before) throw new Error('h2a stopped answering pings after the channel error');
  } finally {
    browser.close();
  }
}

// cond5 row 15 (amendment 14): the broker's M4 overlap probe only works if the
// answer names the probe. h2a 0.98.12 answers the ping without the id, so this is
// an expected failure until the workstation release that carries row 15 lands;
// the `pong` it sends is the record under test, never a shape the broker invented.
async function echoesProbeId(context: Context): Promise<void> {
  const { tap } = await serve(context, rowLifts);
  const probeId = randomBytes(8).toString('base64url');
  const before = tap.count('h2a', 'pong');
  tap.inject({ t: 'ping', at: Date.now(), probeId });
  await until(3_000, () => tap.count('h2a', 'pong') > before);
  const pong = tap.last('h2a', 'pong');
  const answer = pong === undefined || tap.count('h2a', 'pong') === before ? 'nothing' : pong.probeId === undefined ? 'pong, probeId absent' : pong.probeId === probeId ? 'pong, probeId echoed' : 'pong, probeId different';
  if (answer !== 'pong, probeId echoed') throw new Error(`h2a answered the probe with ${answer}`);
}

export const cases: readonly InteropCase[] = [
  { id: 'row-1-protocol-revision', phase: 'link', run: (context) => row(context, 'protocol-revision', ({ tap }) =>
    `h2a offered ${protocolVersionsOf(tap.last('h2a', 'auth'))}, the broker ${protocolVersionsOf(tap.last('broker', 'hello'))}`) },
  { id: 'row-2-ready-boot-id', phase: 'link', run: (context) => row(context, 'boot-id', field('bootId')) },
  { id: 'row-3-ready-trunk-id', phase: 'link', run: (context) => row(context, 'trunk-id', field('trunkId')) },
  { id: 'row-4-ready-hard-expires-at', phase: 'link', run: (context) => row(context, 'hard-expires-at', field('hardExpiresAt')) },
  { id: 'scenario-handshake-ready', phase: 'link', run: async (context) => { await serve(context, []); } },
  { id: 'scenario-heartbeat-renewal', phase: 'link', run: (context) => renews(context, []) },
  { id: 'scenario-workstation-stop', phase: 'link', run: (context) => stops(context, []) },
  { id: 'lifted-heartbeat-renewal', phase: 'link', run: (context) => renews(context, rowLifts) },
  { id: 'lifted-workstation-stop', phase: 'link', run: (context) => stops(context, rowLifts) },
  { id: 'row-5-bye-kill-id', phase: 'link', run: acknowledges },
  { id: 'row-6-hard-expiry-record', phase: 'link', run: readsExpiryNotice },
  { id: 'scenario-kill-acknowledged', phase: 'kill', run: (context) => kills(context, []) },
  { id: 'lifted-kill-acknowledged', phase: 'kill-lifted', run: (context) => kills(context, rowLifts) },
  { id: 'lifted-hard-expiry-notice', phase: 'expiry-lifted', run: (context) => expires(context, [...rowLifts, 'deadline-slack']) },
  { id: 'scenario-hard-expiry-notice', phase: 'expiry', run: (context) => expires(context, []) },
  { id: 'scenario-broker-drain', phase: 'drain', run: (context) => drains(context, []) },
  { id: 'lifted-broker-drain', phase: 'drain-lifted', run: (context) => drains(context, rowLifts) },
  // cond5 B1 (amendment 14): the two broker-side rows a browser-less link can
  // still prove on the wire.
  { id: 'b1-err-before-term-opened', phase: 'link', run: errBeforeOpened },
  { id: 'b1-probe-pong-echoes-probe-id', phase: 'link', run: echoesProbeId },
];
