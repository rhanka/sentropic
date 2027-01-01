/** The record of a phone on channel 0: consumed in every phase, answered only by a worker that may serve. */
import { randomUUID } from 'node:crypto';
import { expect, it, onTestFinished, vi } from 'vitest';
import { canonicalTrunkJson } from '../../src/workstation/link/index.js';
import { PairingRenewal } from '../../src/workstation/link/pairing-renewal.js';
import type { TrunkCatalogueSource } from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-client.js';
import { activeRemoteUpRunner, drainRemoteUpRunnerForCli, productionUpWiring } from '../../src/workstation/local/h2a/runtime/remote-agent/cli-up-runner.js';
import type { PhoneDesk, PhoneLink } from '../../src/workstation/local/h2a/runtime/remote-agent/phone.js';
import { startRemoteRunnerWorker } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-worker.js';
import { readShareAllowlist, setShareOptIn } from '../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { nativeCatalogueSid } from '../../src/workstation/local/h2a/runtime/remote-agent/wire-ids.js';
import { pairedBox } from './fixtures/auto-start.js';
import { querySite } from './fixtures/query-site.js';
import { FAKE_ENROLMENT } from './fixtures/remote-agent-sandbox.js';

const check = { op: 'check', args: {} };
const call = (body: unknown = check, more = {}) => ({ body, q: randomUUID(), ...more });

function linked(automatic: { selected(): boolean; bootDeadline: number } | undefined = { selected: () => true, bootDeadline: 1e9 },
  catalogue?: TrunkCatalogueSource) {
  const links: PhoneLink[] = [], phone = vi.fn<PhoneDesk>(async link => { links.push(link); });
  // Only the current endpoint renews its pairing, which a phone requires. The renewal service stays away.
  vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 503 })));
  onTestFinished(() => { vi.unstubAllGlobals(); });
  const site = querySite({ automatic, catalogue, phone, enrolment: { ...FAKE_ENROLMENT, endpoint: 'wss://remote.example.invalid/trunk/v1' } });
  const socket = site.sockets[0]!;
  /** The admitted link has read six records. */
  let s = 6;
  const raw = (text: (s: number) => string) => {
    const body = Buffer.from(text(s += 1)), head = Buffer.alloc(4);
    head.writeUInt32BE(body.length);
    socket.peer.onMessage(Buffer.concat([head, body]));
  };
  return { site, socket, phone, links, raw };
}

it('ignores a call before the link is ready, and keeps the link', () => {
  const { site, socket, phone } = linked();
  socket.hello();
  socket.answer('clear');
  socket.receive('x-phone', call());
  socket.ready(true, 120_000, 5_800);
  expect(site.client.getState()).toBe('ready');
  expect(phone).not.toHaveBeenCalled();
  expect(socket.close).not.toHaveBeenCalled();
  socket.receive('x-phone', call());
  expect(phone).toHaveBeenCalledExactlyOnceWith(expect.anything(), check);
  const syncing = linked();
  syncing.socket.admit(false);
  syncing.socket.receive('x-phone', call());
  expect(syncing.phone).not.toHaveBeenCalled();
  expect(syncing.socket.close).not.toHaveBeenCalled();
});

it('ignores another spelling, an oversize phone record, another channel, a wrong number and a field too many', () => {
  const { site, socket, phone, raw } = linked();
  socket.admit();
  const record = (s: number, more = {}) => ({ ...call(), ch: 0, s, t: 'x-phone', v: 1, ...more });
  raw(s => JSON.stringify(record(s), null, 1));
  raw(s => canonicalTrunkJson(record(s, { body: { op: 'begin', args: { code: 'A'.repeat(8150) } } })));
  raw(s => canonicalTrunkJson(record(s)).replace('"op":"check"', '"op":"list","op":"check"'));
  raw(s => canonicalTrunkJson(record(s)).replace('"check"', '"\\u0063heck"'));
  raw(s => canonicalTrunkJson(record(s, { q: 'C53AE880-1185-462B-80BE-FD4A865EBE88' })));
  raw(s => canonicalTrunkJson(record(s, { more: 1 })));
  expect(phone).not.toHaveBeenCalled();
  expect(socket.close).not.toHaveBeenCalled();
  raw(s => canonicalTrunkJson(record(s)));
  expect(phone).toHaveBeenCalledOnce();
  expect(site.client.getState()).toBe('ready');
});

it('ignores a call during query wait, drain and invalid catalogue without closing the link', async () => {
  const waiting = linked();
  waiting.socket.hello();
  waiting.socket.receive('x-phone', call());
  expect(waiting.phone).not.toHaveBeenCalled();
  expect(waiting.socket.close).not.toHaveBeenCalled();
  expect(waiting.site.client.getState()).toBe('connecting');
  // A second call stays aligned on sequence and still does not close the link; queryWait itself expires at 2 s.
  waiting.socket.receive('x-phone', call());
  expect(waiting.phone).not.toHaveBeenCalled();
  expect(waiting.socket.close).not.toHaveBeenCalled();
  waiting.site.advance(2_000);
  expect(waiting.socket.close).toHaveBeenCalledOnce();

  const draining = linked();
  draining.socket.admit();
  draining.site.advance(5_800);
  expect(draining.site.client.getState()).toBe('disconnected');
  draining.socket.receive('x-phone', call());
  expect(draining.phone).not.toHaveBeenCalled();
  expect(draining.socket.close).not.toHaveBeenCalled();

  let emit!: (event: { readonly rows: readonly { readonly sessionId: string; readonly state: string;
    readonly workStatus: string; readonly hostKind: 'native'; readonly operable: boolean }[]; readonly truncatedRows: number }) => void;
  const bad = linked({ selected: () => true, bootDeadline: 1e9 }, {
    startWatch: fn => { emit = fn; }, stopWatch() {}, applyRevokedInstances() {}, setInstanceStatus() {},
  });
  bad.socket.admit();
  bad.socket.receive('credit', { ch: 1, receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131_072 });
  bad.socket.receive('watch.start', { ch: 1 });
  await vi.waitFor(() => expect(emit).toBeDefined());
  const row = { sessionId: nativeCatalogueSid('dup'), state: 'live', workStatus: 'idle', hostKind: 'native' as const, operable: true };
  emit({ rows: [row, row], truncatedRows: 0 });
  expect(bad.socket.sent.some(item => item.t === 'err' && item.code === 'catalogue-too-large')).toBe(true);
  bad.socket.receive('x-phone', call());
  expect(bad.phone).not.toHaveBeenCalled();
  expect(bad.socket.close).not.toHaveBeenCalled();
  expect(bad.site.client.getState()).toBe('ready');
});

it('reports pair-ended only on positive pairing expiry, never site-ended', async () => {
  const ended = linked({ selected: () => true, bootDeadline: 103_000 });
  ended.socket.admit();
  ended.socket.receive('x-phone', call());
  await vi.waitFor(() => expect(ended.links[0]!.refusal()).toBeUndefined());
  ended.site.advance(3_000, false);
  expect(ended.links[0]!.refusal()).toBe('pair-ended');

  const siteBox = linked({ selected: () => true, bootDeadline: 1e9 });
  siteBox.socket.admit(true, 3_000);
  siteBox.socket.receive('x-phone', call());
  await vi.waitFor(() => expect(siteBox.links[0]!.refusal()).toBeUndefined());
  siteBox.site.advance(3_000, false);
  expect(siteBox.links[0]!.refusal()).toBe('blocked');

  let boot: number | null = 1_000;
  const renewed = vi.fn();
  const base = Date.parse('2030-01-01T00:00:00.000Z');
  const pairing = new PairingRenewal({
    clock: { setTimeout: () => 0, clearTimeout() {} }, boot: () => boot, random: () => 0.5,
    pausesAtSiteEnd: true, renewed, refused: vi.fn(),
    renew: async () => ({ kind: 'renewed', due: base + 10_000, lease: {
      serverTime: new Date(base).toISOString(), lastRefreshedAt: new Date(base).toISOString(),
      refreshExpiresAt: new Date(base + 5_000).toISOString(), hardExpiresAt: new Date(base + 50_000).toISOString(),
      linkAuthExpiresAt: new Date(base + 20_000).toISOString(), stepUpRequired: false,
    } }),
  });
  pairing.beforeDial(boot, 1_000 + 90 * 86_400_000);
  boot = 1_000 + 15 * 86_400_000;
  expect(pairing.canProve()).toBe(false);
  expect(pairing.pairingEnded).toBe(false); // Unconfirmed initial window is not proven expiry.
  boot = 1_000;
  await vi.waitFor(() => expect(renewed).toHaveBeenCalledOnce());
  expect(pairing.pairingEnded).toBe(false);
  boot = 6_000;
  expect(pairing.pairingEnded).toBe(true); // Site-confirmed refresh expiry passed.
  boot = null;
  expect(pairing.pairingEnded).toBe(false); // Unreadable clock proves nothing.
});

it('answers with the number of the call, and nothing once the link may not serve', async () => {
  let selected = true;
  const { site, socket, links } = linked({ selected: () => selected, bootDeadline: 1e9 });
  socket.admit();
  const question = call();
  socket.receive('x-phone', question);
  const link = links[0]!, value = { op: 'check', value: { allowed: false } } as const;
  await vi.waitFor(() => expect(link.refusal()).toBeUndefined());
  expect(link.send(value, () => true)).toBe(true);
  expect(socket.sent.at(-1)).toMatchObject({ t: 'x-phone-result', ch: 0, q: question.q, body: value, v: 1 });
  const sent = socket.sent.length;
  expect(link.send(value, () => false)).toBe(false);
  selected = false;
  expect(link.refusal()).toBe('blocked');
  expect(link.send(value, () => true)).toBe(false);
  expect(socket.sent).toHaveLength(sent);
  selected = true;
  site.advance(6_000, false);
  expect(link.refusal()).toBe('blocked');
  expect(link.send({ op: 'check', code: 'blocked' })).toBe(false);
});

it('tells a manual worker that automatic start is needed', () => {
  const { socket, links } = (() => {
    const links: PhoneLink[] = [], site = querySite({ phone: async link => { links.push(link); } });
    return { socket: site.sockets[0]!, links };
  })();
  socket.admit();
  socket.receive('x-phone', call());
  expect(links[0]!.refusal()).toBe('automatic');
  expect(links[0]!.send({ op: 'check', code: 'automatic' })).toBe(true);
});

it('serves a phone from the actual automatic worker, until the local stop', async () => {
  const box = pairedBox();
  const code = /code: ([A-Z2-9]{10})/.exec(await box.enable())![1]!;
  const args = await box.prepare(), { env } = args;
  expect(setShareOptIn({ ...box, sid: nativeCatalogueSid('chosen'), hostGeneration: 'a', incarnation: 'b' }).ok).toBe(true);
  vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 503 })));
  const site = querySite({ box, bootAt: 20_000, enrolment: { meshId: box.record.meshId, tenantId: box.record.tenantId,
    enrolmentRef: box.record.enrolmentRef, endpoint: env.H2A_REMOTE_ENDPOINT! } });
  site.client.stop();
  const result = await startRemoteRunnerWorker({ ...args, wiring: { ...productionUpWiring(args), connector: site.connector, clock: site.clock,
    readBootMs: site.store.readBootMs, qualifiedClockSources: { bootTimeMs: site.store.readBootMs, utcMs: site.clock.now, utcErrorBoundMs: () => 10 } } });
  if (!result.ok) throw new Error(result.reason);
  try {
    const socket = site.sockets.at(-1)!;
    socket.admit();
    expect(activeRemoteUpRunner()!.client!.getState()).toBe('ready');
    const ask = async (body: unknown) => {
      const question = call(body);
      socket.receive('x-phone', question);
      return vi.waitFor(() => { const reply = socket.sent.find(item => item.q === question.q); expect(reply).toBeDefined(); return reply!.body; });
    };
    await vi.waitFor(async () => expect(await ask(check)).toEqual({ op: 'check', value: { allowed: false } }));
    expect(await ask({ op: 'begin', args: { code } })).toMatchObject({ op: 'begin', value: {} });
    expect(await ask({ op: 'list', args: {} })).toEqual({ op: 'list', code: 'no-key' });
    const read = readShareAllowlist(box);
    if (!read.ok) throw new Error(read.message);
    const grants = read.file.entries.map(entry => [entry.sid, entry.shareRevision]);
    expect(await ask({ op: 'undo', args: { grants } })).toEqual({ op: 'undo', value: { removed: 1 } });
    const late = call(), sent = socket.sent.length;
    await drainRemoteUpRunnerForCli('down');
    socket.receive('x-phone', late);
    expect(socket.sent.slice(sent).filter(item => item.t === 'x-phone-result')).toEqual([]);
  } finally { result.cleanup(); }
});
