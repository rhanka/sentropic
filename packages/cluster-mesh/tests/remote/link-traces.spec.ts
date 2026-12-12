// RM-C rebuild Lot F — integration and model-based verification
// (DESIGN-state-model.md §1.1–§1.3, §2, §3, §6; SPEC_EVOL_REMOTE_FASTLANE.md
// §7.1–§7.5). A deterministic seeded generator drives one hop through the
// single inbound and the single outbound entry of the link owner, and the
// model re-derives the design invariants after every event:
//   I1  currentness    a capability of another generation is refused, never re-read
//   I2  coherence      one snapshot, one generation, no mixed reset is observable
//   I3  termination    nothing sends, observes or reads after termination
//   I4  deadline       armed exactly while a synchronization is open
//   I5  reset          a replacement generation starts with no connection state
//   I6  refresh        authority optimization preserves allocations and ledgers
//   I7  identity       attachment and node set are immutable per generation
//   I8  atomicity      a refused command commits nothing and spends no `s`
//   I9  conservation   `s` is consecutive per direction, from the model's own count
//   I10 exactly-once   one `s` is observed at most once
//   I11 authorization  every queued record is a valid record that crossed the dispatcher
//   I12 uniqueness     one session, one channel, one binding per generation
//   I13 invalidation   a closed or replaced handle never becomes current again
//   I14 ledger         a ledger exists exactly while its allocation does
//   I15 accounting     credit counters only grow, and only over committed records
//   I16 snapshot       an active generation never holds a half-applied image
//   I17 isolation      catSeq restarts per generation and survives a refresh
//   I18 catalogue auth a slice is only staged for an authorized node
// The generator is a hand-rolled mulberry32 PRNG: no new dependency, and one
// seed replays one trace on every run.
import { describe, expect, it } from 'vitest';
import {
  buildTrunkCatalogueSnapshot,
  type TrunkCatalogueSourceRow,
  type TrunkCatalogueStaging,
} from '../../src/trunk/catalogue.js';
import { createTrunkCreditLane, type TrunkCreditLane } from '../../src/trunk/credit.js';
import { trunkInboundVerdict } from '../../src/trunk/lifecycle.js';
import {
  type TrunkLinkCapability,
  type TrunkLinkDirection,
  type TrunkLinkOwner,
  type TrunkTerminalHandle,
} from '../../src/trunk/link.js';
import { validateTrunkRecord } from '../../src/trunk/records.js';
import { buildTrunkAuthorityImage } from '../../src/trunk/state-sync.js';
import {
  activateTrunkApp,
  activateTrunkLink,
  createTrunkTestLink,
  outboundCapFor,
  terminalCapFor,
  TRUNK_TEST_ATTACHMENT,
  trunkTestActive,
  withoutS,
} from './link-testkit.js';

const NONCE_B = 'BBBBBBBBBBBBBBBBBBBBBB';
const NODE = 'node-1';

/** Deterministic seeded replay: the same seed always yields the same trace. */
const mulberry32 = (seed: number): (() => number) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
};

interface TraceModel {
  readonly link: TrunkLinkOwner;
  /** The outbound `s` space of this hop (§7.1). */
  readonly direction: TrunkLinkDirection;
  /** The inbound `s` space of this hop, advanced only by observation. */
  readonly inboundDirection: TrunkLinkDirection;
  readonly authorized: readonly string[];
  generation: number;
  /** Outbound slots the model has counted, never read back from the owner. */
  emitted: number;
  settled: number;
  inboundObserved: number;
  /** Last applied authority revision, so a refresh always moves forward. */
  revision: number;
  /** Last catalogue ordinal emitted in this generation (I17). */
  catSeq: number | null;
  allocations: Map<number, { readonly sid: string; readonly nodeId: string }>;
  handles: { readonly handle: TrunkTerminalHandle; readonly generation: number }[];
  lane: TrunkCreditLane | null;
  lastSettled: Record<string, unknown> | null;
  surface: TrunkCatalogueStaging | null;
  staleCapability: TrunkLinkCapability | null;
  watching: boolean;
}

const createModel = (link: TrunkLinkOwner, authorized: readonly string[]): TraceModel => {
  const direction: TrunkLinkDirection = link.role() === 'node' ? 'node-to-app' : 'app-to-node';
  const snapshot = link.snapshot();
  return {
    link,
    direction,
    inboundDirection: direction === 'node-to-app' ? 'app-to-node' : 'node-to-app',
    authorized,
    generation: snapshot.generation,
    emitted: snapshot.sequences[direction],
    settled: snapshot.sequences[direction] - link.admittedOutbound().length,
    inboundObserved: snapshot.sequences[direction === 'node-to-app' ? 'app-to-node' : 'node-to-app'],
    revision: 1,
    catSeq: null,
    allocations: new Map(),
    handles: [],
    lane: null,
    lastSettled: null,
    surface: null,
    staleCapability: null,
    watching: false,
  };
};

/** One inbound record: exactly one `s` of the inbound space is observed. */
const inbound = (model: TraceModel, record: Record<string, unknown>) => {
  const before = model.link.snapshot().sequences[model.inboundDirection];
  const result = model.link.dispatchInbound(model.link.transport(), record);
  const after = model.link.snapshot().sequences[model.inboundDirection];
  if (result.observed) {
    expect(after).toBe(before + 1);
    model.inboundObserved += 1;
  } else {
    expect(after).toBe(before);
  }
  return result;
};

/** Settle the queue head on its own transport; a later duplicate settles nothing. */
const settleHead = (model: TraceModel): boolean => {
  const head = model.link.admittedOutbound()[0];
  if (head === undefined) return false;
  expect(model.link.settleOutbound(model.link.transport(), head, true)).toBe(true);
  model.settled += 1;
  model.lastSettled = head;
  return true;
};

const assertInvariants = (model: TraceModel): void => {
  const { link, direction, inboundDirection } = model;
  const snapshot = link.snapshot();
  const admitted = link.admittedOutbound();
  const terminated = link.termination();

  // I2 — one coherent aggregate: every view names the same generation.
  expect(snapshot.generation).toBe(model.generation);
  expect(snapshot.generation).toBe(link.generation());
  expect(snapshot.role).toBe(link.role());
  expect(snapshot.phase).toBe(link.phase());
  expect(snapshot.syncGeneration).toBe(link.syncGeneration());
  expect(snapshot.activationDeadlineAt).toBe(link.deadlineAt());
  expect(snapshot.termination).toBe(terminated);
  expect(Object.isFrozen(snapshot)).toBe(true);

  // I7 — the authenticated identity of the generation never moves.
  expect(link.attachment()).toBe(snapshot.attachment);
  expect(snapshot.attachment).toEqual(TRUNK_TEST_ATTACHMENT);
  expect(link.authorizedNodes()).toEqual(model.authorized);
  expect(Object.isFrozen(link.authorizedNodes())).toBe(true);
  expect(link.isNodeAuthorized('node-9')).toBe(false);

  // I1 — a capability of a previous generation is refused on every use.
  if (model.staleCapability !== null) {
    expect(() => (model.staleCapability as TrunkLinkCapability).peek()).toThrow(RangeError);
    expect(model.staleCapability.assertOpen()).toEqual({ ok: false, code: 'sync-state-invalid' });
  }

  // I9 — `s` conservation per direction, from the model's own count.
  expect(snapshot.sequences[direction]).toBe(model.emitted);
  expect(snapshot.sequences[inboundDirection]).toBe(model.inboundObserved);
  expect(Object.isFrozen(admitted)).toBe(true);
  if (terminated === null) {
    expect(admitted).toHaveLength(model.emitted - model.settled);
    admitted.forEach((record, index) => {
      expect(record.s).toBe(model.settled + index);
    });
  } else {
    expect(admitted).toHaveLength(0);
  }

  // I11 — nothing reaches the queue outside the one dispatcher's schema.
  for (const record of admitted) expect(validateTrunkRecord(record).ok).toBe(true);

  // I18 — no record stages, publishes or retains data for an unauthorized node.
  expect(model.authorized).not.toContain('node-9');
  expect(link.catalogueSlice('node-9')).toBeNull();
  expect(link.catalogueSliceFor(TRUNK_TEST_ATTACHMENT, 'node-9')).toBeNull();
  if (link.role() === 'node' && (snapshot.phase === 'ACTIVE' || snapshot.phase === 'REFRESHING')) {
    // §7.2/§7.5: the lane owns the node filter, so a local publish refusal
    // spends no `s`, queues nothing and leaves the link live.
    const lane = link.issueCapability({ purpose: 'credit-lane', direction: 'node-to-app', channel: 1 });
    expect(link.dispatchOutbound(lane, {
      v: 1, t: 'cat.delta', ch: 1, nodeId: 'node-9', upserts: [], removes: [],
    })).toEqual({ ok: false, code: 'credit-node-mismatch' });
    expect(link.snapshot().sequences[direction]).toBe(model.emitted);
    expect(link.admittedOutbound()).toHaveLength(model.emitted - model.settled);
    expect(link.termination()).toBe(terminated);
  }

  // I16 — an active generation never holds a half-applied image.
  if (snapshot.phase === 'ACTIVE') expect(snapshot.authorityPending).toBe(false);

  // I4 — the activation deadline is armed exactly while a sync is open.
  if (
    snapshot.phase === 'ACTIVE'
    || snapshot.phase === 'TERMINATED'
    || snapshot.phase === 'HANDSHAKING'
  ) {
    expect(snapshot.activationDeadlineAt).toBeNull();
  } else {
    expect(snapshot.activationDeadlineAt).not.toBeNull();
  }

  // I12/I13/I14 — allocation, handle and ledger agree on one identity.
  const channels = [...model.allocations.keys()];
  expect(new Set(channels).size).toBe(channels.length);
  for (const entry of model.handles) {
    const handle = entry.handle;
    const live = entry.generation === model.generation ? model.allocations.get(handle.ch) : undefined;
    if (live === undefined || live.sid !== handle.sid || terminated !== null) {
      expect(handle.isCurrent()).toBe(false);
      expect(handle.state()).toBe('CLOSED');
      continue;
    }
    expect(handle.isCurrent()).toBe(true);
    const binding = link.binding(handle.ch);
    if (binding === null) continue;
    expect(binding.sid).toBe(live.sid);
    expect(link.bindingForSid(live.sid)?.ch).toBe(handle.ch);
  }
  if (link.role() === 'node') {
    const open = terminated === null && (snapshot.phase === 'ACTIVE' || snapshot.phase === 'REFRESHING');
    expect(link.creditLedger(1, 'node-to-app') === null).toBe(!open);
    for (const ch of channels) {
      const ledger = link.creditLedger(ch, 'node-to-app');
      if (open) {
        expect(ledger).toMatchObject({ ch, generation: model.generation });
      } else {
        expect(ledger).toBeNull();
      }
    }
  }

  // I3 — termination closes every surface of the generation.
  if (terminated !== null) {
    expect(snapshot.phase).toBe('TERMINATED');
    expect(link.deadlineAt()).toBeNull();
    expect(link.watching()).toBe(false);
    expect(link.propagationFence()).toBeNull();
    expect(link.instanceNonce()).toBeNull();
    for (const ch of channels) expect(link.binding(ch)).toBeNull();
    expect(link.assertActive()).toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(link.dispatchInbound(link.transport(), {
      v: 1, t: 'ping', ch: 0, s: model.inboundObserved,
    })).toMatchObject({ ok: false, code: 'link-terminated', observed: false, terminated: true });
    expect(link.expireIfDue({
      generation: model.generation, syncGeneration: link.syncGeneration(),
    })).toBe(false);
    // I17 — a retired receiver surface observes nothing of its own generation.
    if (model.surface !== null) {
      expect(model.surface.slice(NODE)).toBeNull();
      expect(model.surface.sliceFor(TRUNK_TEST_ATTACHMENT, NODE)).toBeNull();
    }
  }
};

/** An activated node-role hop with its catalogue lane (§7.2, §7.4). */
const nodeHop = (now: () => number): TrunkLinkOwner => {
  const link = createTrunkTestLink({
    attachment: TRUNK_TEST_ATTACHMENT,
    authorizedNodes: [NODE, 'node-2'],
    role: 'node',
    now,
    deadlineMs: 15_000,
  });
  activateTrunkLink(link);
  return link;
};

const terminalPayload = {
  generation: 1,
  incarnation: 1,
  status: 'open',
  latestSeq: 0,
  gap: false,
  modePrefix: '',
  controllerEpoch: 0,
  holderKind: 'none' as const,
  size: { cols: 80, rows: 24 },
};

const termOut = (ch: number, sid: string, seq: number): Record<string, unknown> => ({
  v: 1,
  t: 'term.out',
  ch,
  s: 0,
  sid,
  incarnation: 1,
  firstSeq: seq,
  lastSeq: seq,
  seg: 0,
  segLast: true,
  dataB64: 'QQ==',
});

describe('RM-C Lot F model-based traces (§1–§3, §7)', () => {
  it('holds I1–I18 after every node-hop event of a seeded trace', () => {
    let clock = 1_000_000;
    const now = (): number => clock;
    const link = nodeHop(now);
    const model = createModel(link, [NODE, 'node-2']);
    const random = mulberry32(0x5eed_0001);

    const lane = (): TrunkCreditLane => {
      if (model.lane === null) {
        model.lane = createTrunkCreditLane({
          hopId: 'trunk:er-1',
          direction: 'node-to-app',
          ch: 1,
          attachmentKey: 'trunk:er-1',
          link,
        });
      }
      return model.lane;
    };
    const handleOf = (ch: number): TrunkTerminalHandle | null =>
      model.handles.find((entry) => entry.handle.ch === ch && entry.handle.isCurrent())?.handle ?? null;

    const delta = (): boolean => {
      const catalogue = lane();
      const slot = model.emitted;
      catalogue.push(NODE, {
        v: 1, t: 'cat.delta', ch: 1, s: 0, catSeq: 0, nodeId: NODE, upserts: [], removes: [`a-${slot}`],
      });
      const pulled = catalogue.pull();
      if (pulled === null) return false;
      // I9/I17 — the owner allocated exactly the next slot and the next catSeq.
      expect(pulled.s).toBe(slot);
      expect(pulled.catSeq).toBe((model.catSeq ?? 0) + 1);
      model.emitted += 1;
      model.catSeq = pulled.catSeq;
      // I15 — the ledger grew by exactly the record that crossed.
      expect(link.creditLedger(1, 'node-to-app')).toMatchObject({
        nextOrdinal: pulled.catSeq + 1,
        cumulativeRecords: pulled.catSeq,
      });
      return true;
    };

    const allocate = (): boolean => {
      const ch = [2, 3, 4].find((candidate) => !model.allocations.has(candidate));
      if (ch === undefined) return false;
      const bound = link.bindTerminal(terminalCapFor(link), {
        attachment: link.attachment(), sid: `sess-${ch}`, nodeId: NODE, ch,
      });
      if (!bound.ok) throw new Error(`expected an allocation: ${bound.code}`);
      expect(bound.channel).toMatchObject({ ch, nodeId: NODE, state: 'PENDING' });
      // I8 — a refused bind commits nothing: this one committed one allocation.
      model.allocations.set(ch, { sid: `sess-${ch}`, nodeId: NODE });
      model.handles.push({ handle: bound.handle, generation: model.generation });
      return true;
    };

    const open = (): boolean => {
      const pending = [...model.allocations.keys()].find((ch) => link.binding(ch)?.state === 'PENDING');
      const handle = pending === undefined ? null : handleOf(pending);
      if (pending === undefined || handle === null) return false;
      const opened = link.openTerminal(terminalCapFor(link), handle, terminalPayload);
      if (!opened.ok) throw new Error(`expected term.opened: ${opened.code}`);
      expect(opened.record).toMatchObject({ t: 'term.opened', ch: pending, s: model.emitted });
      model.emitted += 1;
      expect(link.binding(pending)?.state).toBe('OPEN');
      return true;
    };

    const emitOut = (): boolean => {
      const ch = [...model.allocations.keys()].find((candidate) => link.binding(candidate)?.state === 'OPEN');
      if (ch === undefined) return false;
      const sid = model.allocations.get(ch)?.sid as string;
      const ledger = link.creditLedger(ch, 'node-to-app');
      if (ledger === null) return false;
      const terminalLane = createTrunkCreditLane({
        hopId: 'trunk:er-1', direction: 'node-to-app', ch, attachmentKey: 'trunk:er-1', link,
      });
      terminalLane.push(NODE, termOut(ch, sid, ledger.nextOrdinal));
      const pulled = terminalLane.pull();
      if (pulled === null) return false;
      expect(pulled.s).toBe(model.emitted);
      expect(pulled.catSeq).toBe(ledger.nextOrdinal);
      model.emitted += 1;
      expect(link.creditLedger(ch, 'node-to-app')).toMatchObject({
        nextOrdinal: ledger.nextOrdinal + 1,
        cumulativeBytes: ledger.cumulativeBytes + 1,
      });
      return true;
    };

    const close = (): boolean => {
      const ch = [...model.allocations.keys()].find((candidate) => handleOf(candidate) !== null);
      if (ch === undefined) return false;
      const handle = handleOf(ch) as TrunkTerminalHandle;
      const sequenceBefore = link.snapshot().sequences[model.direction];
      expect(link.closeTerminal(terminalCapFor(link), handle)).toMatchObject({ ok: true, ch });
      // I8 — closing spends no `s`, destroys the ledger and kills the handle.
      expect(link.snapshot().sequences[model.direction]).toBe(sequenceBefore);
      expect(link.creditLedger(ch, 'node-to-app')).toBeNull();
      expect(handle.isCurrent()).toBe(false);
      model.allocations.delete(ch);
      return true;
    };

    const grant = (): boolean => {
      const ch = [1, ...model.allocations.keys()].find((candidate) => {
        const ledger = link.creditLedger(candidate, 'node-to-app');
        return ledger !== null && model.allocations.has(candidate) === (candidate !== 1);
      });
      if (ch === undefined) return false;
      const ledger = link.creditLedger(ch, 'node-to-app');
      if (ledger === null) return false;
      const capability = link.issueCapability({
        purpose: 'credit-lane', direction: 'node-to-app', channel: ch,
      });
      // I15 — an absolute grant advances what the receiver saw and keeps the
      // in-flight window inside its bound (§7.4 rule 2).
      const windowSeq = ledger.sendLimitSeq - ledger.receivedThroughSeq;
      const windowBytes = ledger.sendLimitBytes - ledger.receivedThroughBytes;
      const receivedThroughSeq = ledger.nextOrdinal - 1;
      const receivedThroughBytes = ledger.cumulativeBytes;
      expect(link.applyCredit(capability, {
        hopId: 'trunk:er-1',
        direction: 'node-to-app',
        ch,
        linkGeneration: model.generation,
        creditRevision: ledger.creditRevision + 1,
        receivedThroughSeq,
        receivedThroughBytes,
        sendLimitSeq: receivedThroughSeq + windowSeq,
        sendLimitBytes: receivedThroughBytes + windowBytes,
      })).toBe('allow');
      expect(link.creditLedger(ch, 'node-to-app')).toMatchObject({
        creditRevision: ledger.creditRevision + 1,
        receivedThroughSeq,
        receivedThroughBytes,
      });
      return true;
    };

    const refresh = (): boolean => {
      const syncGeneration = (link.syncGeneration() ?? 0) + 1;
      const revision = model.revision + 1;
      const image = buildTrunkAuthorityImage({
        syncGeneration, stateRevision: revision, revocations: [], grants: [], firstS: model.inboundObserved,
      });
      if (!image.ok) throw new Error(`expected a refresh image: ${image.code}`);
      const allocationsBefore = [...model.allocations.keys()].sort();
      const catalogueBefore = link.creditLedger(1, 'node-to-app');
      for (const record of image.records) expect(inbound(model, record).ok).toBe(true);
      // The node acknowledges the applied image on its own outbound space.
      expect(link.admittedOutbound().at(-1)).toMatchObject({ t: 'state.applied', s: model.emitted });
      model.emitted += 1;
      expect(link.phase()).toBe('REFRESHING');
      const head = image.records[0] as Record<string, unknown>;
      expect(inbound(model, {
        v: 1,
        t: 'state.active',
        ch: 0,
        s: model.inboundObserved,
        syncGeneration: head.syncGeneration,
        stateRevision: head.stateRevision,
        imageSha256: image.imageSha256,
      }).ok).toBe(true);
      expect(link.phase()).toBe('ACTIVE');
      // I6 — an authority refresh preserves allocations and credit counters.
      expect([...model.allocations.keys()].sort()).toEqual(allocationsBefore);
      expect(link.creditLedger(1, 'node-to-app')).toMatchObject({
        cumulativeBytes: catalogueBefore?.cumulativeBytes,
        cumulativeRecords: catalogueBefore?.cumulativeRecords,
      });
      // I2/I16 — the active generation holds one complete image.
      expect(link.snapshot().authorityActive).toBe(true);
      model.revision = revision;
      // §7.2: a complete image at or beyond the grant's revision lifts the fence.
      expect(link.propagationFence()).toBeNull();
      return true;
    };

    const events: (() => boolean)[] = [
      delta, delta, allocate, open, emitOut, grant, close, refresh,
      (): boolean => {
        model.watching = !model.watching;
        expect(inbound(model, {
          v: 1, t: model.watching ? 'watch.start' : 'watch.stop', ch: 0, s: model.inboundObserved,
        }).ok).toBe(true);
        expect(link.watching()).toBe(model.watching);
        return true;
      },
      (): boolean => {
        expect(inbound(model, {
          v: 1, t: 'instance.bound', ch: 0, s: model.inboundObserved,
          instanceId: 'inst-1', status: 'live', reason: '', bindNonce: NONCE_B,
        }).ok).toBe(true);
        expect(link.instanceStatus('inst-1')).toBe('live');
        expect(link.instanceNonce()).toBe(NONCE_B);
        return true;
      },
      (): boolean => {
        expect(inbound(model, {
          v: 1, t: 'prop.grant', ch: 0, s: model.inboundObserved, stateRevision: model.revision,
        }).ok).toBe(true);
        expect(link.propagationFence()).toBe(model.revision);
        return true;
      },
      (): boolean => settleHead(model),
      (): boolean => {
        if (model.lastSettled === null) return false;
        // I10 — a duplicated completion for a record that already crossed settles nothing.
        expect(link.settleOutbound(link.transport(), model.lastSettled, true)).toBe(false);
        return true;
      },
      (): boolean => {
        // I4 — a timer of another synchronization attempt never expires this one.
        const staleAttempt = (link.syncGeneration() ?? 0) + 1;
        expect(link.expireIfDue({
          generation: model.generation, syncGeneration: staleAttempt,
        })).toBe(false);
        expect(link.termination()).toBeNull();
        return true;
      },
    ];

    assertInvariants(model);
    for (let step = 0; step < 18; step += 1) {
      let applied = false;
      for (let attempt = 0; attempt < 4 && !applied; attempt += 1) {
        const event = events[Math.floor(random() * events.length)] as () => boolean;
        applied = event();
        clock += 20;
      }
      assertInvariants(model);
      if (link.termination() !== null) break;
    }

    // I1/I5/I10 — a replacement generation retires every surface of the old one.
    if (link.termination() === null) {
      model.staleCapability = link.issueCapability({ purpose: 'lifecycle', direction: 'node-to-app' });
      const dead = model.handles.map((entry) => entry.handle).find((handle) => handle.isCurrent()) ?? null;
      link.beginGeneration(model.generation + 1, link.lifecycleToken());
      model.generation += 1;
      model.emitted = 0;
      model.settled = 0;
      model.inboundObserved = 0;
      model.catSeq = null;
      model.lane = null;
      model.lastSettled = null;
      model.allocations.clear();
      const reset = link.snapshot();
      expect(reset).toMatchObject({
        generation: model.generation,
        phase: 'HANDSHAKING',
        syncGeneration: null,
        activationDeadlineAt: null,
        sequences: { 'node-to-app': 0, 'app-to-node': 0 },
        authorityActive: false,
        authorityPending: false,
        termination: null,
      });
      expect(link.watching()).toBe(false);
      expect(link.instanceNonce()).toBeNull();
      expect(link.propagationFence()).toBeNull();
      expect(link.creditLedger(1, 'node-to-app')).toBeNull();
      for (const ch of [...model.allocations.keys()]) expect(link.binding(ch)).toBeNull();
      if (dead !== null) expect(dead.isCurrent()).toBe(false);
      assertInvariants(model);

      activateTrunkLink(link);
      model.emitted = link.snapshot().sequences[model.direction];
      model.inboundObserved = link.snapshot().sequences[model.inboundDirection];
      model.settled = model.emitted - link.admittedOutbound().length;
      for (let step = 0; step < 6; step += 1) {
        let applied = false;
        for (let attempt = 0; attempt < 4 && !applied; attempt += 1) {
          const event = events[Math.floor(random() * events.length)] as () => boolean;
          applied = event();
          clock += 20;
        }
        assertInvariants(model);
        if (link.termination() !== null) break;
      }
    }

    // I3 — termination retires every surface, ledger and handle at once.
    if (link.termination() === null) {
      link.terminate('bye', { lifecycleToken: link.lifecycleToken() });
      expect(link.termination()).toMatchObject({ code: 'bye', preAdmission: false });
      assertInvariants(model);
      expect(link.dispatchOutbound(outboundCapFor(link), { v: 1, t: 'ping', ch: 0 }))
        .toMatchObject({ ok: false, code: 'sync-state-invalid' });
    }
  });
});

// Both hops share one wire and one set of counters per direction, but never
// one counter: the app's `app-to-node` space and the node's `node-to-app`
// space advance independently (§7.1).
describe('RM-C Lot F both hops (§7.1, §7.5)', () => {
  it('keeps one independent sequence space per hop and direction', () => {
    const node = createTrunkTestLink({
      attachment: TRUNK_TEST_ATTACHMENT, authorizedNodes: [NODE], role: 'node',
    });
    const app = createTrunkTestLink({
      attachment: TRUNK_TEST_ATTACHMENT, authorizedNodes: [NODE], role: 'app',
    });
    activateTrunkLink(node);
    activateTrunkApp(app);
    // Each hop counts only its own records: the node outbound space is its own
    // queue, and the app outbound space fills the node inbound one.
    const nodeOutbound = node.snapshot().sequences['node-to-app'];
    const nodeInbound = node.snapshot().sequences['app-to-node'];
    const appOutbound = app.snapshot().sequences['app-to-node'];
    expect(nodeOutbound).toBe(node.admittedOutbound().length);
    expect(appOutbound).toBe(app.admittedOutbound().length);
    expect(nodeInbound).toBe(appOutbound);
    // The app's next app→node record is admissible on the node's matrix and
    // consumes exactly that hop's own slot.
    const ping = app.dispatchOutbound(outboundCapFor(app), { v: 1, t: 'ping', ch: 0 });
    expect(ping).toMatchObject({ ok: true, s: appOutbound });
    expect(app.snapshot().sequences['app-to-node']).toBe(appOutbound + 1);
    // … and the node's own outbound space is untouched by the app's traffic.
    expect(node.snapshot().sequences['node-to-app']).toBe(nodeOutbound);
    expect(node.snapshot().sequences).toEqual({ 'node-to-app': nodeOutbound, 'app-to-node': nodeInbound });
    const record = app.admittedOutbound().at(-1) as Record<string, unknown>;
    expect(record.s).toBe(appOutbound);
    // The receiving hop observes it at exactly its own next inbound slot.
    expect(node.dispatchInbound(node.transport(), record).ok).toBe(true);
    expect(node.snapshot().sequences['app-to-node']).toBe(appOutbound + 1);
    expect(node.snapshot().sequences['node-to-app']).toBe(nodeOutbound);
  });
});

const ISO = '2026-12-11T00:00:00.000Z';

const catalogueRow = (sid: string): TrunkCatalogueSourceRow => ({
  sid,
  name: `name-${sid}`,
  workspaceLabel: `ws-${sid}`,
  cliHost: 'cli-1',
  workStatus: '_working',
  terminalHost: NODE,
  startedAt: ISO,
});

const catalogueRows = (count: number): TrunkCatalogueSourceRow[] =>
  Array.from({ length: count }, (_, index) => catalogueRow(`s-${String(index).padStart(2, '0')}`));

/** An activated app-role hop: the requester side of the trunk hop (§7.2). */
const appHop = (now: () => number, authority: { revision: number } = { revision: 1 }): TrunkLinkOwner => {
  const link = createTrunkTestLink({
    attachment: TRUNK_TEST_ATTACHMENT,
    authorizedNodes: [NODE, 'node-2'],
    role: 'app',
    now,
    deadlineMs: 15_000,
    // §7.2: the app compares a staged image with durable authority before it
    // serializes state.active, so the trace advances that store explicitly.
    currentAuthorityRevision: () => authority.revision,
  });
  activateTrunkApp(link);
  return link;
};

const resumeInput = (ch: number, epoch: number | null): Parameters<TrunkLinkOwner['translateResume']>[1] => ({
  sid: `sess-${ch}`,
  nodeId: NODE,
  ch,
  mode: 'observe',
  afterSeq: 0,
  receivedSegBytes: 0,
  cols: 80,
  rows: 24,
  epoch,
  lastAckedInSeq: 0,
  generation: 1,
  incarnation: 1,
});

describe('RM-C Lot F app-hop trace and teardown (§2.2, §4.1, §7.2)', () => {
  it('holds I1–I18 after every app-hop event of a seeded trace', () => {
    let clock = 2_000_000;
    const now = (): number => clock;
    const authority = { revision: 1 };
    const link = appHop(now, authority);
    const model = createModel(link, [NODE, 'node-2']);
    const random = mulberry32(0x5eed_0002);
    const currentHandle = (ch: number): TrunkTerminalHandle | null =>
      model.handles.find((entry) => entry.generation === model.generation
        && entry.handle.ch === ch && entry.handle.isCurrent())?.handle ?? null;

    const resume = (): boolean => {
      const ch = [2, 3, 4].find((candidate) => !model.allocations.has(candidate));
      if (ch === undefined) return false;
      const epoch = model.revision % 2 === 0 ? model.revision : null;
      const translated = link.translateResume(terminalCapFor(link), resumeInput(ch, epoch));
      if (!translated.ok) throw new Error(`expected a resume translation: ${translated.code}`);
      // I9/§7.2: the prescribed records take consecutive slots and are never a resume.
      expect(translated.records.map((record) => record.t)).toEqual(
        epoch === null ? ['term.open'] : ['term.open', 'term.in.sync'],
      );
      expect(translated.records.map((record) => record.s)).toEqual(
        epoch === null ? [model.emitted] : [model.emitted, model.emitted + 1],
      );
      // Both records are admissible on the node hop's inbound matrix.
      for (const record of translated.records) {
        expect(trunkInboundVerdict(record.t as string, 'node', 'ACTIVE')).toEqual({ ok: true });
      }
      model.emitted += translated.records.length;
      model.allocations.set(ch, { sid: `sess-${ch}`, nodeId: NODE });
      model.handles.push({ handle: translated.handle, generation: model.generation });
      expect(translated.handle.state()).toBe('PENDING');
      return true;
    };

    const reopen = (): boolean => {
      const ch = [...model.allocations.keys()].find((candidate) => currentHandle(candidate) !== null);
      const handle = ch === undefined ? null : currentHandle(ch);
      if (ch === undefined || handle === null) return false;
      const reopened = link.reopenTerminal(terminalCapFor(link), handle, {
        mode: 'observe', afterSeq: 40, receivedSegBytes: 12, cols: 120, rows: 40,
      });
      if (!reopened.ok) throw new Error(`expected a re-open: ${reopened.code}`);
      expect(reopened.record).toMatchObject({ t: 'term.open', ch, s: model.emitted });
      model.emitted += 1;
      return true;
    };

    const close = (): boolean => {
      const ch = [...model.allocations.keys()].find((candidate) => currentHandle(candidate) !== null);
      const handle = ch === undefined ? null : currentHandle(ch);
      if (ch === undefined || handle === null) return false;
      const sid = model.allocations.get(ch)?.sid as string;
      const sequenceBefore = link.snapshot().sequences[model.direction];
      expect(link.closeTerminal(terminalCapFor(link), handle)).toMatchObject({ ok: true, ch });
      // I8/I12/I13 — closing spends no `s`, drops the mapping and kills the handle.
      expect(link.snapshot().sequences[model.direction]).toBe(sequenceBefore);
      expect(link.binding(ch)).toBeNull();
      expect(link.bindingForSid(sid)).toBeNull();
      expect(handle.isCurrent()).toBe(false);
      expect(link.reopenTerminal(terminalCapFor(link), handle, {
        mode: 'observe', afterSeq: 0, receivedSegBytes: 0, cols: 80, rows: 24,
      })).toEqual({ ok: false, code: 'terminal-unauthorized' });
      model.allocations.delete(ch);
      return true;
    };

    const catalogue = (): boolean => {
      if (model.surface === null) model.surface = link.attachCatalogue({ nodeId: NODE });
      const catSeq = (model.catSeq ?? 0) + 1;
      const built = buildTrunkCatalogueSnapshot({
        nodeId: NODE,
        snapId: `snap-${catSeq}`,
        rows: catalogueRows(3),
        catSeq,
        s: link.snapshot().sequences[model.inboundDirection],
      });
      if (!built.ok) throw new Error(`expected a snapshot: ${built.code}`);
      const before = link.snapshot().sequences[model.inboundDirection];
      for (const record of built.records) expect(model.surface.stage(record).ok).toBe(true);
      // I10/I17 — every catalogue record observed its own slot exactly once.
      expect(link.snapshot().sequences[model.inboundDirection]).toBe(before + built.records.length);
      model.inboundObserved = before + built.records.length;
      model.catSeq = catSeq + built.records.length - 1;
      // I16 — the committed slice is complete, never a half-staged image.
      expect(link.catalogueSlice(NODE)).toMatchObject({ fresh: true, snapId: `snap-${catSeq}` });
      return true;
    };

    const refresh = (): boolean => {
      const syncGeneration = (link.syncGeneration() ?? 0) + 1;
      const revision = model.revision + 1;
      const image = buildTrunkAuthorityImage({
        syncGeneration, stateRevision: revision, revocations: [], grants: [], firstS: model.emitted,
      });
      if (!image.ok) throw new Error(`expected a refresh image: ${image.code}`);
      const capability = outboundCapFor(link);
      const allocationsBefore = [...model.allocations.keys()].sort();
      for (const record of image.records) {
        expect(link.dispatchOutbound(capability, withoutS(record)).ok).toBe(true);
        model.emitted += 1;
      }
      expect(link.phase()).toBe('REFRESHING');
      const head = image.records[0] as Record<string, unknown>;
      expect(inbound(model, {
        v: 1,
        t: 'state.applied',
        ch: 0,
        s: model.inboundObserved,
        syncGeneration: head.syncGeneration,
        stateRevision: head.stateRevision,
        imageSha256: image.imageSha256,
      }).ok).toBe(true);
      // I8 — an image at or beyond another authority revision never serializes:
      // the app holds state.active back and spends no `s` on the refusal.
      authority.revision = revision + 1;
      expect(link.dispatchOutbound(capability, withoutS(trunkTestActive(image))))
        .toEqual({ ok: false, code: 'authority-revision-changed' });
      expect(link.snapshot().sequences[model.direction]).toBe(model.emitted);
      authority.revision = revision;
      expect(link.dispatchOutbound(capability, withoutS(trunkTestActive(image))).ok).toBe(true);
      model.emitted += 1;
      expect(link.phase()).toBe('ACTIVE');
      // I6 — an authority refresh preserves every connection-local allocation.
      expect([...model.allocations.keys()].sort()).toEqual(allocationsBefore);
      model.revision = revision;
      return true;
    };

    const events: (() => boolean)[] = [
      resume, resume, reopen, close, catalogue, refresh,
      (): boolean => {
        // §7.2: the app originates the subscription, and the node's matrix
        // admits it — the two hops share the wire, never a direction.
        const watching = link.dispatchOutbound(outboundCapFor(link), { v: 1, t: 'watch.start', ch: 0 });
        if (!watching.ok) return false;
        expect(watching).toMatchObject({ ok: true, s: model.emitted });
        expect(trunkInboundVerdict('watch.start', 'node', 'ACTIVE')).toEqual({ ok: true });
        model.emitted += 1;
        return true;
      },
      (): boolean => {
        // §7.2: an answer the app never receives is refused by the matrix, and
        // the refusal still consumed its own inbound slot exactly once.
        expect(inbound(model, {
          v: 1, t: 'instance.bound', ch: 0, s: model.inboundObserved,
          instanceId: 'inst-1', status: 'live', reason: '', bindNonce: NONCE_B,
        })).toMatchObject({
          ok: false, code: 'record-not-admitted', observed: true, terminated: false,
        });
        expect(link.instanceNonce()).not.toBe(NONCE_B);
        return true;
      },
      (): boolean => {
        const pushed = inbound(model, {
          v: 1,
          t: 'prop.push',
          ch: 0,
          s: model.inboundObserved,
          xferId: `x-${model.emitted}`,
          fromMeshId: TRUNK_TEST_ATTACHMENT.meshId,
          fromTenantId: TRUNK_TEST_ATTACHMENT.tenantId,
          fromEnrolmentRef: 'er-2',
          resourceKind: 'session',
          resourceId: 'res-1',
          meta: {},
        });
        expect(pushed).toMatchObject({ ok: true, observed: true });
        // §7.2: every push is answered with exactly one prop.ack.
        expect(link.admittedOutbound().at(-1)).toMatchObject({ t: 'prop.ack', s: model.emitted });
        model.emitted += 1;
        return true;
      },
      (): boolean => settleHead(model),
      (): boolean => {
        if (model.lastSettled === null) return false;
        expect(link.settleOutbound(link.transport(), model.lastSettled, true)).toBe(false);
        return true;
      },
      (): boolean => {
        const staleAttempt = (link.syncGeneration() ?? 0) + 1;
        expect(link.expireIfDue({
          generation: model.generation, syncGeneration: staleAttempt,
        })).toBe(false);
        expect(link.termination()).toBeNull();
        return true;
      },
    ];

    assertInvariants(model);
    for (let step = 0; step < 16; step += 1) {
      let applied = false;
      for (let attempt = 0; attempt < 4 && !applied; attempt += 1) {
        const event = events[Math.floor(random() * events.length)] as () => boolean;
        applied = event();
        clock += 20;
      }
      assertInvariants(model);
      if (link.termination() !== null) break;
    }
    expect(model.catSeq).not.toBeNull();

    // I3 — terminating the app hop retires the receiver surface of its generation.
    if (link.termination() === null) {
      link.terminate('bye', { lifecycleToken: link.lifecycleToken() });
      expect(link.termination()).toMatchObject({ code: 'bye' });
      assertInvariants(model);
    }
  });

  it('observes nothing from a stale transport, a delayed completion or a retired receiver', () => {
    const link = appHop(() => 3_000_000);
    const surface = link.attachCatalogue({ nodeId: NODE });
    const built = buildTrunkCatalogueSnapshot({
      nodeId: NODE, snapId: 'snap-1', rows: catalogueRows(3), catSeq: 1, s: link.snapshot().sequences['node-to-app'],
    });
    if (!built.ok) throw new Error(`expected a snapshot: ${built.code}`);
    for (const record of built.records) expect(surface.stage(record).ok).toBe(true);
    expect(surface.slice(NODE)).toMatchObject({ snapId: 'snap-1', fresh: true });

    const staleTransport = link.transport();
    const head = link.admittedOutbound()[0];
    const inboundBefore = link.snapshot().sequences['app-to-node'];
    link.beginGeneration(link.generation() + 1, link.lifecycleToken());
    activateTrunkApp(link);
    // I1/I10 — a callback of the replaced transport observes nothing at all.
    expect(link.dispatchInbound(staleTransport, {
      v: 1, t: 'ping', ch: 0, s: inboundBefore,
    })).toMatchObject({ ok: false, code: 'stale-transport', observed: false, terminated: false });
    expect(link.snapshot().sequences['app-to-node']).toBe(inboundBefore);
    // I10 — a delayed completion for a record of the previous generation settles nothing.
    if (head !== undefined) expect(link.settleOutbound(staleTransport, head, true)).toBe(false);
    // I4 — a delayed timer of the previous generation expires nothing.
    expect(link.expireIfDue({
      generation: link.generation() - 1, syncGeneration: link.syncGeneration(),
    })).toBe(false);
    expect(link.termination()).toBeNull();
    // I17 — the surface of the replaced generation observes nothing of its own.
    expect(surface.slice(NODE)).toBeNull();
    expect(surface.sliceFor(TRUNK_TEST_ATTACHMENT, NODE)).toBeNull();

    // I3 — and a terminated generation retires its own receiver surface too.
    const current = link.attachCatalogue({ nodeId: NODE });
    const fresh = buildTrunkCatalogueSnapshot({
      nodeId: NODE, snapId: 'snap-2', rows: catalogueRows(3), catSeq: 1, s: link.snapshot().sequences['node-to-app'],
    });
    if (!fresh.ok) throw new Error(`expected a snapshot: ${fresh.code}`);
    for (const record of fresh.records) expect(current.stage(record).ok).toBe(true);
    expect(current.slice(NODE)).toMatchObject({ snapId: 'snap-2', fresh: true });
    link.terminate('bye', { lifecycleToken: link.lifecycleToken() });
    expect(current.slice(NODE)).toBeNull();
    expect(current.sliceFor(TRUNK_TEST_ATTACHMENT, NODE)).toBeNull();
    // Historical reads stay on the owner API (§4.3) and termination preserves
    // the last fully applied slice verbatim (§7.2): only a replacement
    // generation revokes freshness, because only it can refine the slice.
    expect(link.catalogueSlice(NODE)).toMatchObject({ snapId: 'snap-2', fresh: true });
  });

  it('tears the app-side resume mapping down with its binding, its close and its generation', () => {
    const link = appHop(() => 4_000_000);
    const capability = terminalCapFor(link);
    const first = link.translateResume(capability, resumeInput(2, null));
    if (!first.ok) throw new Error(`expected a translation: ${first.code}`);
    expect(first.handle.state()).toBe('PENDING');
    expect(link.binding(2)).toMatchObject({ sid: 'sess-2', ch: 2, state: 'PENDING' });
    expect(link.bindingForSid('sess-2')?.ch).toBe(2);

    // I8/I12 — one session owns one channel, and a refused translation spends no `s`.
    const sequenceBefore = link.snapshot().sequences['app-to-node'];
    expect(link.translateResume(capability, { ...resumeInput(2, null), sid: 'sess-9' }))
      .toEqual({ ok: false, code: 'terminal-channel-mismatch' });
    expect(link.snapshot().sequences['app-to-node']).toBe(sequenceBefore);

    // A close destroys the mapping: the handle, the channel and the session all go.
    expect(link.closeTerminal(capability, first.handle)).toMatchObject({ ok: true, ch: 2 });
    expect(link.binding(2)).toBeNull();
    expect(link.bindingForSid('sess-2')).toBeNull();
    expect(first.handle.isCurrent()).toBe(false);
    expect(link.reopenTerminal(capability, first.handle, {
      mode: 'observe', afterSeq: 0, receivedSegBytes: 0, cols: 80, rows: 24,
    })).toEqual({ ok: false, code: 'terminal-unauthorized' });

    // A later resume of the same session starts a fresh binding, never the old one.
    const again = link.translateResume(capability, resumeInput(2, null));
    if (!again.ok) throw new Error(`expected a new translation: ${again.code}`);
    expect(again.handle).not.toBe(first.handle);
    expect(again.handle.state()).toBe('PENDING');

    // I5/I13 — a generation replacement retires the mapping without a close.
    link.beginGeneration(link.generation() + 1, link.lifecycleToken());
    expect(again.handle.isCurrent()).toBe(false);
    expect(again.handle.channel()).toBeNull();
    activateTrunkApp(link);
    expect(link.binding(2)).toBeNull();
    expect(link.bindingForSid('sess-2')).toBeNull();
    // The replaced generation's capability can never translate again.
    expect(link.translateResume(capability, resumeInput(2, null)))
      .toEqual({ ok: false, code: 'sync-state-invalid' });
  });
});
