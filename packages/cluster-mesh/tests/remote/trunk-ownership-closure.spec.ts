// §8 merge criterion — no operational surface may reset, reactivate, rebind,
// allocate sequence numbers or mutate generation-scoped state independently of
// the link owner. The set under test is not written by hand: `buildSurfaceModel`
// derives, from the compiled trunk module surface, every operation that can
// mutate generation-scoped state (direct writes to state it did not create,
// writes reached through the closure, and stateful products returned by an
// exported factory), together with every production consumer of the trunk in
// every module-reference form the compiler supports. This spec classifies the
// derived set exactly and asserts each member's ownership, so a new surface, a
// new mutating member or a new consumer fails here until it is reviewed in.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  buildTrunkTermInSync, buildTrunkTermOpen, buildTrunkTermOpened, createTrunkActivationGate,
  createTrunkAuthorityStaging, createTrunkCatalogueReducer,
  createTrunkCatalogueStaging, createTrunkCreditLane, createTrunkLinkSequencer,
  createTrunkTerminalTable, takeTrunkS, trunkRecordJcsBytes, validateTrunkRecord, verifyTrunkInstanceBind,
  type RemoteCreditGrant, type TrunkLinkCapability, type TrunkLinkOwner, type TrunkLifecycleToken,
  type TrunkTerminalHandle, type TrunkTransport,
} from '../../src/trunk/index.js';
import { buildSurfaceModel, ENTRY_POINTS } from './trunk-surface-model.js';
import { TRUNK_TEST_ATTACHMENT, activateTrunkApp, activateTrunkLink, createTrunkTestLink } from './link-testkit.js';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '../../src');
const MODEL = buildSurfaceModel();
const CATALOGUE_SEAT_READERS = ['workstation/portfolio/seats.ts', 'workstation/portfolio/seats-worker.ts', 'workstation/portfolio/seats-worker-port.ts', 'workstation/portfolio/seats-git.ts'];

it('keeps the catalogue seat readers outside trunk ownership', () => {
  for (const file of CATALOGUE_SEAT_READERS) {
    expect(readFileSync(join(SRC, file), 'utf8')).toBeTruthy();
    expect(MODEL.consumers.filter(reference => reference.from === file)).toEqual([]);
    expect(MODEL.derived.filter(member => member.surface.startsWith(file + '#'))).toEqual([]);
  }
});

/**
 * How each derived member is owned. `owner-command` is a mutating operation of
 * the owner itself; `owner-transient` writes only the command-boundary flags;
 * `owner-held` is a stateful surface the owner constructs or accepts through
 * its `link` option; `owner-path-read` is invoked by owner commands but writes
 * no owner-scope binding; `detached` has no owner edge and no owner-typed
 * parameter, so its state is not generation-scoped.
 */
type Kind = 'owner-command' | 'owner-transient' | 'owner-held' | 'owner-path-read' | 'detached';

/** The explicit classification of the derived set: one line per surface. */
const CLASSIFIED: Readonly<Record<string, Kind>> = {
  // Standalone profile checks only inspect their arguments. The type graph now includes
  // canonical-json.encode, which also flags TextEncoder.encode by method name.
  'trunk/sx.ts#acceptsSxWatch': 'detached',
  'trunk/sx.ts#isSxRecord': 'detached',
  'trunk/sx.ts#isSxWatch': 'detached',
  'trunk/labels.ts#sanitizeTrunkLabel': 'detached',
  'trunk/labels.ts#trunkLabelJcsBytes': 'detached',
  'trunk/labels.ts#trunkLabelUtf8Bytes': 'detached',
  // Only inspects its argument, through the byte measure above.
  'trunk/phone.ts#isPhoneName': 'detached',
  // The byte bound canonicalizes the input by sorting a fresh key array. No owner edge.
  'trunk/claude-change.ts#isClaudeFrame': 'detached',
  // link.ts — the owner's own commands.
  'trunk/link.ts#createTrunkLinkOwner': 'owner-command',
  'trunk/link.ts#TrunkLinkOwner.applyCredit': 'owner-command',
  'trunk/link.ts#TrunkLinkOwner.attachCatalogue': 'owner-command',
  'trunk/link.ts#TrunkLinkOwner.beginGeneration': 'owner-command',
  'trunk/link.ts#TrunkLinkOwner.bindTerminal': 'owner-command',
  'trunk/link.ts#TrunkLinkOwner.closeTerminal': 'owner-command',
  'trunk/link.ts#TrunkLinkOwner.dispatchInbound': 'owner-command',
  'trunk/link.ts#TrunkLinkOwner.dispatchOutbound': 'owner-command',
  'trunk/link.ts#TrunkLinkOwner.expireIfDue': 'owner-command',
  'trunk/link.ts#TrunkLinkOwner.issueCapability': 'owner-command',
  'trunk/link.ts#TrunkLinkOwner.openTerminal': 'owner-command',
  'trunk/link.ts#TrunkLinkOwner.reopenTerminal': 'owner-command',
  'trunk/link.ts#TrunkLinkOwner.settleOutbound': 'owner-command',
  'trunk/link.ts#TrunkLinkOwner.terminate': 'owner-command',
  'trunk/link.ts#TrunkLinkOwner.translateResume': 'owner-command',
  'trunk/link.ts#TrunkLinkOwner.binding': 'owner-transient',
  'trunk/link.ts#TrunkLinkOwner.bindingForSid': 'owner-transient',
  // Sequence allocation belongs to the owner; the port and the funnel are
  // standalone state spaces that never reach the owner's counters.
  'trunk/seq.ts#createTrunkLinkSequencer': 'owner-held',
  'trunk/seq.ts#TrunkLinkSequencer.next': 'owner-held',
  'trunk/seq.ts#TrunkLinkSequencer.observe': 'owner-held',
  'trunk/seq.ts#TrunkLinkSequencer.reset': 'owner-held',
  'trunk/seq.ts#takeTrunkS': 'owner-held',
  // Terminal bindings: one owner-installed table per generation.
  'trunk/terminal.ts#createTrunkTerminalTable': 'owner-held',
  'trunk/terminal.ts#TrunkTerminalTable.allocate': 'owner-held',
  'trunk/terminal.ts#TrunkTerminalTable.confirm': 'owner-held',
  'trunk/terminal.ts#TrunkTerminalTable.updateRecovery': 'owner-held',
  'trunk/terminal.ts#TrunkTerminalTable.close': 'owner-held',
  // Catalogue mutation: the reducer is owner-held; the staging factory either
  // delegates to the attached owner surface or refuses a second owner.
  'trunk/catalogue.ts#createTrunkCatalogueReducer': 'owner-held',
  'trunk/catalogue.ts#createTrunkCatalogueReducer.stage': 'owner-held',
  'trunk/catalogue.ts#createTrunkCatalogueReducer.stageAdmitted': 'owner-held',
  'trunk/catalogue.ts#createTrunkCatalogueReducer.discardPending': 'owner-held',
  'trunk/catalogue.ts#createTrunkCatalogueReducer.retire': 'owner-held',
  'trunk/catalogue.ts#createTrunkCatalogueReducer.reset': 'owner-held',
  'trunk/catalogue.ts#createTrunkCatalogueStaging': 'owner-held',
  'trunk/catalogue.ts#TrunkCatalogueStaging.stage': 'owner-held',
  'trunk/catalogue.ts#TrunkCatalogueStaging.retire': 'owner-held',
  'trunk/catalogue.ts#TrunkCatalogueStaging.reset': 'owner-held',
  // Credit: a lane bound to a link holds no ledger of its own.
  'trunk/credit.ts#createTrunkCreditLane': 'owner-held',
  'trunk/credit.ts#TrunkCreditLane.push': 'owner-held',
  'trunk/credit.ts#TrunkCreditLane.pull': 'owner-held',
  'trunk/credit.ts#TrunkCreditLane.applyCredit': 'owner-held',
  // Authority staging: the owner supplies the activation predicate.
  'trunk/state-sync.ts#createTrunkAuthorityStaging': 'owner-held',
  'trunk/state-sync.ts#TrunkAuthorityStaging.stage': 'owner-held',
  'trunk/state-sync.ts#TrunkAuthorityStaging.reset': 'owner-held',
  'trunk/state-sync.ts#TrunkAuthorityStaging.peekBegin': 'owner-path-read',
  'trunk/state-sync.ts#TrunkAuthorityStaging.instanceActAllowed': 'owner-path-read',
  // Operations the owner calls that write no owner-scope binding.
  'trunk/records.ts#validateTrunkRecord': 'owner-path-read',
  'trunk/wire.ts#trunkRecordJcsBytes': 'owner-path-read',
  'trunk/handshake.ts#verifyTrunkInstanceBind': 'owner-path-read',
  'trunk/terminal.ts#buildTrunkTermInSync': 'owner-path-read',
  'trunk/terminal.ts#buildTrunkTermOpen': 'owner-path-read',
  'trunk/terminal.ts#buildTrunkTermOpened': 'owner-path-read',
  // Stateful but detached surfaces: no owner edge, no owner-typed option.
  'trunk/catalogue.ts#buildTrunkCatalogueDeltas': 'detached',
  'trunk/catalogue.ts#buildTrunkCatalogueSnapshot': 'detached',
  'trunk/catalogue.ts#buildTrunkCatalogueTooLargeErr': 'detached',
  'trunk/catalogue.ts#projectTrunkCatalogue': 'detached',
  'trunk/handshake.ts#buildTrunkReady': 'detached',
  'trunk/handshake.ts#createTrunkLinkVerifier': 'detached',
  'trunk/handshake.ts#signTrunkAuth': 'detached',
  'trunk/handshake.ts#TrunkLinkVerifier.issueChallenge': 'detached',
  'trunk/handshake.ts#TrunkLinkVerifier.verifyAuth': 'detached',
  'trunk/handshake.ts#verifyTrunkAuthSignature': 'detached',
  'trunk/lifecycle.ts#buildTrunkEnrolLifecycle': 'detached',
  'trunk/lifecycle.ts#buildTrunkPing': 'detached',
  'trunk/lifecycle.ts#buildTrunkPong': 'detached',
  'trunk/lifecycle.ts#createTrunkRefreshVerifier': 'detached',
  'trunk/lifecycle.ts#signTrunkEnrolRefresh': 'detached',
  'trunk/lifecycle.ts#TrunkRefreshVerifier.issueChallenge': 'detached',
  'trunk/lifecycle.ts#TrunkRefreshVerifier.verify': 'detached',
  'trunk/state-sync.ts#buildTrunkAuthorityImage': 'detached',
  'trunk/state-sync.ts#buildTrunkStateActive': 'detached',
  'trunk/state-sync.ts#buildTrunkStateApplied': 'detached',
  'trunk/state-sync.ts#createTrunkActivationGate': 'detached',
  'trunk/state-sync.ts#TrunkActivationGate.activate': 'detached',
  'trunk/state-sync.ts#TrunkActivationGate.arm': 'detached',
  'trunk/state-sync.ts#TrunkActivationGate.reset': 'detached',
  'trunk/terminal.ts#buildTrunkResume': 'detached',
  'trunk/terminal.ts#buildTrunkTermAckRecords': 'detached',
  'trunk/terminal.ts#buildTrunkTermGap': 'detached',
  'trunk/terminal.ts#buildTrunkTermOutRecords': 'detached',
  'trunk/terminal.ts#buildTrunkTermSynced': 'detached',
  'trunk/terminal.ts#createTrunkInputDedupLog': 'detached',
  'trunk/terminal.ts#createTrunkInputDedupLog.ackThrough': 'detached',
  'trunk/terminal.ts#createTrunkInputDedupLog.endEpoch': 'detached',
  'trunk/terminal.ts#createTrunkInputDedupLog.record': 'detached',
  'trunk/terminal.ts#createTrunkInputDedupLog.sync': 'detached',
  'trunk/terminal.ts#createTrunkTermOutputApplier': 'detached',
  'trunk/terminal.ts#createTrunkTermOutputApplier.apply': 'detached',
  'trunk/wire.ts#decodeTrunkFrame': 'detached',
  'trunk/wire.ts#encodeTrunkFrame': 'detached',
};

const clock = { t: 2_000_000 };
const activeNode = (): TrunkLinkOwner => {
  const link = createTrunkTestLink({
    attachment: TRUNK_TEST_ATTACHMENT, authorizedNodes: ['node-1', 'node-2'], role: 'node',
    now: () => clock.t, deadlineMs: 15_000,
  });
  activateTrunkLink(link);
  expect(link.phase()).toBe('ACTIVE');
  return link;
};
const activeApp = (): TrunkLinkOwner => {
  const link = createTrunkTestLink({
    attachment: TRUNK_TEST_ATTACHMENT, authorizedNodes: ['node-1', 'node-2'], role: 'app',
    now: () => clock.t, deadlineMs: 15_000,
  });
  activateTrunkApp(link);
  expect(link.phase()).toBe('ACTIVE');
  return link;
};

/** Every generation-scoped observable of one owner, as one comparable string. */
const ownedState = (link: TrunkLinkOwner): string => JSON.stringify({
  snapshot: link.snapshot(),
  admitted: link.admittedOutbound(),
  bindings: [0, 1, 2, 3].map((ch) => link.binding(ch)),
  bindingsBySid: ['sess-1', 'sess-2'].map((sid) => link.bindingForSid(sid)),
  credit: [0, 1, 2, 3].flatMap((ch) => [
    link.creditLedger(ch, 'node-to-app'), link.creditLedger(ch, 'app-to-node'),
  ]),
  termination: link.termination(),
});

const forgedCapability = (): TrunkLinkCapability => {
  const closed = { ok: false, code: 'sync-state-invalid' } as const;
  return {
    purpose: 'terminal', direction: 'node-to-app', peek: () => 0, generation: () => 1,
    assertOpen: () => closed, assertActive: () => closed, attachment: () => TRUNK_TEST_ATTACHMENT,
    isNodeAuthorized: () => false, snapshot: () => ({}) as never,
  } as unknown as TrunkLinkCapability;
};
const forgedHandle = (): TrunkTerminalHandle => ({
  ch: 2, sid: 'sess-2', nodeId: 'node-1', generation: 1, channel: () => null,
  state: () => 'PENDING', isCurrent: () => false,
} as unknown as TrunkTerminalHandle);
const staleTransport = (generation = 1): TrunkTransport => Object.freeze({ id: 'stale', generation });
const forgedToken = (generation = 1): TrunkLifecycleToken => Object.freeze({ generation }) as TrunkLifecycleToken;
const closedGate = { assertOpen: () => ({ ok: false, code: 'sync-state-invalid' } as const) };
const bindRequest = { attachment: TRUNK_TEST_ATTACHMENT, sid: 'sess-2', nodeId: 'node-1', ch: 2 };

/**
 * Per-member ownership probes. Each one drives the member through a path that
 * is not the owner's: a forged or stale credential must be refused, and a
 * foreign instance's mutation must leave every owner observable unchanged.
 * `owner-held` probes therefore compare `ownedState` before and after, so a
 * single shared state space would fail the comparison.
 */
const PROBES: Readonly<Record<string, (context: { node: TrunkLinkOwner; app: TrunkLinkOwner }) => void>> = {
  'trunk/link.ts#createTrunkLinkOwner': ({ node }) => {
    // A second owner never accepts the first owner's lifecycle credential.
    const second = activeNode();
    expect(() => second.beginGeneration(3, node.lifecycleToken())).toThrow(/stale/);
  },
  'trunk/link.ts#TrunkLinkOwner.beginGeneration': ({ node }) => {
    expect(() => node.beginGeneration(9, forgedToken(node.generation()))).toThrow(/stale/);
  },
  'trunk/link.ts#TrunkLinkOwner.issueCapability': ({ node }) => {
    expect(() => node.issueCapability({
      purpose: 'inventory', direction: 'node-to-app', transport: staleTransport(),
    })).toThrow(/current transport/);
  },
  'trunk/link.ts#TrunkLinkOwner.attachCatalogue': () => {
    const app = activeApp();
    app.attachCatalogue({ nodeId: 'node-1' });
    expect(() => app.attachCatalogue({ nodeId: 'node-1' })).toThrow(/one current app link receiver/);
  },
  'trunk/link.ts#TrunkLinkOwner.bindTerminal': ({ node }) => {
    expect(node.bindTerminal(forgedCapability(), bindRequest)).toEqual({ ok: false, code: 'sync-state-invalid' });
  },
  'trunk/link.ts#TrunkLinkOwner.openTerminal': ({ node }) => {
    expect(node.openTerminal(forgedCapability(), forgedHandle(), {
      generation: 1, incarnation: 1, status: 'open', latestSeq: 0, gap: false,
      mode: 'open', afterSeq: 0, receivedSegBytes: 0, cols: 80, rows: 24, epoch: 1,
    })).toEqual({ ok: false, code: 'sync-state-invalid' });
  },
  'trunk/link.ts#TrunkLinkOwner.reopenTerminal': ({ app }) => {
    expect(app.reopenTerminal(forgedCapability(), forgedHandle(), {
      mode: 'observe', afterSeq: 0, receivedSegBytes: 0, cols: 80, rows: 24,
    })).toEqual({ ok: false, code: 'sync-state-invalid' });
  },
  'trunk/link.ts#TrunkLinkOwner.closeTerminal': ({ node }) => {
    expect(node.closeTerminal(forgedCapability(), forgedHandle())).toEqual({ ok: false, code: 'sync-state-invalid' });
  },
  'trunk/link.ts#TrunkLinkOwner.translateResume': ({ app }) => {
    expect(app.translateResume(forgedCapability(), {
      sid: 'sess-2', nodeId: 'node-1', ch: 2, mode: 'observe', afterSeq: 0,
      receivedSegBytes: 0, cols: 80, rows: 24, epoch: 1, lastAckedInSeq: 0,
      generation: 1, incarnation: 1,
    })).toEqual({ ok: false, code: 'terminal-unauthorized' });
  },
  'trunk/link.ts#TrunkLinkOwner.applyCredit': ({ node }) => {
    expect(node.applyCredit(forgedCapability(), {} as RemoteCreditGrant)).toBe('relay_frame_conflict');
  },
  'trunk/link.ts#TrunkLinkOwner.dispatchInbound': ({ node }) => {
    expect(node.dispatchInbound(staleTransport(), { t: 'ping' })).toMatchObject({ ok: false, code: 'stale-transport' });
  },
  'trunk/link.ts#TrunkLinkOwner.dispatchOutbound': ({ node }) => {
    expect(node.dispatchOutbound(forgedCapability(), { t: 'ping' })).toEqual({ ok: false, code: 'sync-state-invalid' });
  },
  'trunk/link.ts#TrunkLinkOwner.settleOutbound': ({ node }) => {
    expect(node.settleOutbound(staleTransport(), {}, true)).toBe(false);
  },
  'trunk/link.ts#TrunkLinkOwner.expireIfDue': ({ node }) => {
    expect(node.expireIfDue({ generation: node.generation() + 7, syncGeneration: null })).toBe(false);
  },
  'trunk/link.ts#TrunkLinkOwner.terminate': ({ node }) => {
    expect(() => node.terminate('inventory', { lifecycleToken: forgedToken() })).toThrow(/stale/);
  },
  'trunk/link.ts#TrunkLinkOwner.binding': ({ node }) => {
    const before = ownedState(node);
    expect(node.binding(3)).toBeNull();
    expect(ownedState(node)).toBe(before);
  },
  'trunk/link.ts#TrunkLinkOwner.bindingForSid': ({ node }) => {
    const before = ownedState(node);
    expect(node.bindingForSid('sess-absent')).toBeNull();
    expect(ownedState(node)).toBe(before);
  },
  'trunk/seq.ts#createTrunkLinkSequencer': ({ node }) => {
    const before = ownedState(node);
    expect(createTrunkLinkSequencer(7).generation()).toBe(7);
    expect(ownedState(node)).toBe(before);
  },
  'trunk/seq.ts#TrunkLinkSequencer.next': ({ node }) => {
    const before = ownedState(node);
    const foreign = createTrunkLinkSequencer(7);
    expect(foreign.next()).toBe(0);
    expect(ownedState(node)).toBe(before);
  },
  'trunk/seq.ts#TrunkLinkSequencer.observe': ({ node }) => {
    const before = ownedState(node);
    expect(createTrunkLinkSequencer(7).observe(0)).toBe(true);
    expect(ownedState(node)).toBe(before);
  },
  'trunk/seq.ts#TrunkLinkSequencer.reset': ({ node }) => {
    const before = ownedState(node);
    const foreign = createTrunkLinkSequencer(7);
    foreign.next();
    foreign.reset(99);
    expect(ownedState(node)).toBe(before);
  },
  'trunk/seq.ts#takeTrunkS': ({ node }) => {
    const before = ownedState(node);
    expect(takeTrunkS(createTrunkLinkSequencer(7))).toBe(0);
    expect(ownedState(node)).toBe(before);
  },
  'trunk/terminal.ts#createTrunkTerminalTable': ({ node }) => {
    const before = ownedState(node);
    expect(createTrunkTerminalTable(7).generation).toBe(7);
    expect(ownedState(node)).toBe(before);
  },
  'trunk/terminal.ts#TrunkTerminalTable.allocate': ({ node }) => {
    const before = ownedState(node);
    expect(createTrunkTerminalTable(7).allocate({ sid: 'sess-9', nodeId: 'node-1', ch: 9, mode: 'open', afterSeq: 0, receivedSegBytes: 0 }).ok).toBe(true);
    expect(node.binding(9)).toBeNull();
    expect(ownedState(node)).toBe(before);
  },
  'trunk/terminal.ts#TrunkTerminalTable.confirm': ({ node }) => {
    const before = ownedState(node);
    const foreign = createTrunkTerminalTable(7);
    foreign.allocate({ sid: 'sess-9', nodeId: 'node-1', ch: 9, mode: 'open', afterSeq: 0, receivedSegBytes: 0 });
    expect(foreign.confirm({ ch: 9, sid: 'sess-9', nodeId: 'node-1', hostGeneration: 1, incarnation: 1 }).ok).toBe(true);
    expect(ownedState(node)).toBe(before);
  },
  'trunk/terminal.ts#TrunkTerminalTable.updateRecovery': ({ node }) => {
    const before = ownedState(node);
    const foreign = createTrunkTerminalTable(7);
    foreign.allocate({ sid: 'sess-9', nodeId: 'node-1', ch: 9, mode: 'resume', afterSeq: 4, receivedSegBytes: 8 });
    expect(foreign.updateRecovery(9, 5, 9).afterSeq).toBe(5);
    expect(ownedState(node)).toBe(before);
  },
  'trunk/terminal.ts#TrunkTerminalTable.close': ({ node }) => {
    const before = ownedState(node);
    const foreign = createTrunkTerminalTable(7);
    foreign.allocate({ sid: 'sess-9', nodeId: 'node-1', ch: 9, mode: 'open', afterSeq: 0, receivedSegBytes: 0 });
    expect(foreign.close(9)).toBe(true);
    expect(ownedState(node)).toBe(before);
  },
  'trunk/catalogue.ts#createTrunkCatalogueReducer': ({ node }) => {
    const before = ownedState(node);
    createTrunkCatalogueReducer({
      attachment: TRUNK_TEST_ATTACHMENT, sSequencer: createTrunkLinkSequencer(7), activationGate: closedGate,
    });
    expect(ownedState(node)).toBe(before);
  },
  'trunk/catalogue.ts#createTrunkCatalogueReducer.stage': ({ node }) => {
    const before = ownedState(node);
    const reducer = createTrunkCatalogueReducer({
      attachment: TRUNK_TEST_ATTACHMENT, sSequencer: createTrunkLinkSequencer(7), activationGate: closedGate,
    });
    expect(reducer.stage({ t: 'cat.delta', ch: 1, s: 0, catSeq: 1, upserts: [], removes: [] }))
      .toEqual({ ok: false, code: 'sync-state-invalid', closesLink: true, preAdmission: true });
    expect(ownedState(node)).toBe(before);
  },
  'trunk/catalogue.ts#createTrunkCatalogueReducer.stageAdmitted': ({ node }) => {
    const before = ownedState(node);
    const reducer = createTrunkCatalogueReducer({
      attachment: TRUNK_TEST_ATTACHMENT, sSequencer: createTrunkLinkSequencer(7), activationGate: closedGate,
    });
    expect(reducer.stageAdmitted({ t: 'cat.delta' }).ok).toBe(false);
    expect(ownedState(node)).toBe(before);
  },
  'trunk/catalogue.ts#createTrunkCatalogueReducer.discardPending': ({ node }) => {
    const before = ownedState(node);
    const reducer = createTrunkCatalogueReducer({
      attachment: TRUNK_TEST_ATTACHMENT, sSequencer: createTrunkLinkSequencer(7), activationGate: closedGate,
    });
    reducer.discardPending();
    expect(ownedState(node)).toBe(before);
  },
  'trunk/catalogue.ts#createTrunkCatalogueReducer.retire': ({ node }) => {
    const before = ownedState(node);
    createTrunkCatalogueReducer({
      attachment: TRUNK_TEST_ATTACHMENT, sSequencer: createTrunkLinkSequencer(7), activationGate: closedGate,
    }).retire();
    expect(ownedState(node)).toBe(before);
  },
  'trunk/catalogue.ts#createTrunkCatalogueReducer.reset': ({ node }) => {
    const before = ownedState(node);
    createTrunkCatalogueReducer({
      attachment: TRUNK_TEST_ATTACHMENT, sSequencer: createTrunkLinkSequencer(7), activationGate: closedGate,
    }).reset();
    expect(ownedState(node)).toBe(before);
  },
  'trunk/catalogue.ts#createTrunkCatalogueStaging': ({ app }) => {
    // One owner for link-wide state: a link-bound staging refuses a second
    // sequencer or gate instead of resetting the owner's.
    expect(() => createTrunkCatalogueStaging({
      attachment: TRUNK_TEST_ATTACHMENT, link: app, sSequencer: createTrunkLinkSequencer(7),
    })).toThrow(/never from a second owner/);
  },
  'trunk/catalogue.ts#TrunkCatalogueStaging.stage': () => {
    const app = activeApp();
    const before = ownedState(app);
    // A link-bound staging cannot be constructed beside the owner: the only
    // staging that exists is the receiver surface the owner attached.
    expect(() => createTrunkCatalogueStaging({
      attachment: TRUNK_TEST_ATTACHMENT, link: app, sSequencer: createTrunkLinkSequencer(7),
    })).toThrow(/never from a second owner/);
    expect(ownedState(app)).toBe(before);
    const surface = app.attachCatalogue({ nodeId: 'node-1' });
    // The receiver surface stages through the owner, so a pre-admission
    // schema fault closes the link the owner reports, not a private copy.
    const staged = surface.stage({ t: 'cat.delta' });
    expect(staged.closesLink).toBe(true);
    expect(app.phase()).toBe('TERMINATED');
    expect(app.termination()?.code).toBe('trunk_schema_bad_version');
  },
  'trunk/catalogue.ts#TrunkCatalogueStaging.retire': () => {
    const app = activeApp();
    const surface = app.attachCatalogue({ nodeId: 'node-1' });
    const before = ownedState(app);
    expect(() => surface.retire()).toThrow(/belongs to the trunk link/);
    expect(ownedState(app)).toBe(before);
  },
  'trunk/catalogue.ts#TrunkCatalogueStaging.reset': () => {
    const app = activeApp();
    const surface = app.attachCatalogue({ nodeId: 'node-1' });
    const before = ownedState(app);
    expect(() => surface.reset()).toThrow(/belongs to the trunk link/);
    expect(ownedState(app)).toBe(before);
  },
  'trunk/credit.ts#createTrunkCreditLane': ({ node }) => {
    expect(() => createTrunkCreditLane({
      hopId: 'h', direction: 'node-to-app', attachmentKey: 'k', link: node,
      sSequencer: createTrunkLinkSequencer(7),
    })).toThrow(/never from a second owner/);
  },
  'trunk/credit.ts#TrunkCreditLane.push': ({ node }) => {
    const before = ownedState(node);
    const lane = createTrunkCreditLane({
      hopId: 'h', direction: 'node-to-app', ch: 1, linkGeneration: 7, attachmentKey: 'k',
      sSequencer: createTrunkLinkSequencer(7), activationGate: closedGate,
    });
    lane.push('node-1', { t: 'cat.delta' });
    expect(lane.pendingCount()).toBe(1);
    expect(ownedState(node)).toBe(before);
  },
  'trunk/credit.ts#TrunkCreditLane.pull': ({ node }) => {
    const before = ownedState(node);
    const lane = createTrunkCreditLane({
      hopId: 'h', direction: 'node-to-app', ch: 1, linkGeneration: 7, attachmentKey: 'k',
      sSequencer: createTrunkLinkSequencer(7), activationGate: closedGate,
    });
    lane.push('node-1', { t: 'cat.delta' });
    expect(lane.pull()).toBeNull();
    expect(ownedState(node)).toBe(before);
  },
  'trunk/credit.ts#TrunkCreditLane.applyCredit': ({ node }) => {
    const before = ownedState(node);
    const lane = createTrunkCreditLane({
      hopId: 'h', direction: 'node-to-app', ch: 1, linkGeneration: 7, attachmentKey: 'k',
      sSequencer: createTrunkLinkSequencer(7), activationGate: closedGate,
    });
    expect(lane.applyCredit({} as RemoteCreditGrant)).not.toBe('relay_frame_conflict_missing');
    expect(ownedState(node)).toBe(before);
  },
  'trunk/state-sync.ts#createTrunkAuthorityStaging': ({ node }) => {
    expect(() => createTrunkAuthorityStaging({} as never)).toThrow(/activation gate/);
    const before = ownedState(node);
    createTrunkAuthorityStaging({ activationGate: closedGate });
    expect(ownedState(node)).toBe(before);
  },
  'trunk/state-sync.ts#TrunkAuthorityStaging.stage': ({ node }) => {
    const before = ownedState(node);
    const staging = createTrunkAuthorityStaging({ activationGate: closedGate });
    expect(staging.stage({ t: 'state.begin' })).toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(ownedState(node)).toBe(before);
  },
  'trunk/state-sync.ts#TrunkAuthorityStaging.reset': ({ node }) => {
    const before = ownedState(node);
    createTrunkAuthorityStaging({ activationGate: closedGate }).reset();
    expect(ownedState(node)).toBe(before);
  },
  'trunk/state-sync.ts#TrunkAuthorityStaging.peekBegin': ({ node }) => {
    const before = ownedState(node);
    const staging = createTrunkAuthorityStaging({ activationGate: closedGate });
    expect(staging.peekBegin({ t: 'state.begin' })).toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(ownedState(node)).toBe(before);
  },
  'trunk/state-sync.ts#TrunkAuthorityStaging.instanceActAllowed': ({ node }) => {
    const before = ownedState(node);
    const staging = createTrunkAuthorityStaging({ activationGate: closedGate });
    expect(staging.instanceActAllowed('inst-x')).toBe(false);
    expect(ownedState(node)).toBe(before);
  },
  'trunk/records.ts#validateTrunkRecord': ({ node }) => {
    const before = ownedState(node);
    expect(validateTrunkRecord({ t: 'ping' }).ok).toBe(false);
    expect(ownedState(node)).toBe(before);
  },
  'trunk/wire.ts#trunkRecordJcsBytes': ({ node }) => {
    const before = ownedState(node);
    const bytes = trunkRecordJcsBytes({ v: 1, t: 'ping', ch: 0, s: 0 });
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(new TextDecoder().decode(bytes)).toBe('{"ch":0,"s":0,"t":"ping","v":1}');
    expect(() => trunkRecordJcsBytes(null)).toThrow(/trunk_payload_not_object/);
    expect(ownedState(node)).toBe(before);
  },
  'trunk/handshake.ts#verifyTrunkInstanceBind': ({ node }) => {
    const before = ownedState(node);
    // An unbound record never verifies: the check is a pure decision, and the
    // instance context it is given is the caller's, not the owner's.
    expect(verifyTrunkInstanceBind({}, {
      meshId: 'remote-prod', endpoint: 'wss://remote.example/trunk/v1',
      tenantId: 'sentropic', enrolmentRef: 'er-1', nodeId: 'node-1',
    }, new Uint8Array(32))).toBe(false);
    expect(ownedState(node)).toBe(before);
  },
  'trunk/terminal.ts#buildTrunkTermInSync': ({ node }) => {
    const before = ownedState(node);
    // The builder spends the sequence space it is handed, never the owner's:
    // the owner reports the same counters before and after.
    const sequencer = createTrunkLinkSequencer(7);
    const openGate = { assertOpen: () => ({ ok: true } as const) };
    const built = buildTrunkTermInSync(
      { sid: 'sess-2', generation: 7, incarnation: 1, epoch: 1, lastAckedInSeq: 3 }, sequencer, openGate,
    );
    expect(built.ok).toBe(true);
    expect(sequencer.next()).toBe(1);
    expect(buildTrunkTermInSync(
      { sid: 'sess-2', generation: 7, incarnation: 1, epoch: 1, lastAckedInSeq: 3 },
      createTrunkLinkSequencer(7), closedGate,
    )).toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(ownedState(node)).toBe(before);
  },
  'trunk/terminal.ts#buildTrunkTermOpen': ({ node }) => {
    const before = ownedState(node);
    const sequencer = createTrunkLinkSequencer(7);
    const openGate = { assertOpen: () => ({ ok: true } as const) };
    const built = buildTrunkTermOpen(
      { sid: 'sess-2', mode: 'observe', afterSeq: 4, receivedSegBytes: 8, cols: 80, rows: 24 },
      sequencer, openGate,
    );
    expect(built.ok).toBe(true);
    expect(sequencer.next()).toBe(1);
    expect(buildTrunkTermOpen(
      { sid: 'sess-2', mode: 'observe', afterSeq: 4, receivedSegBytes: 8, cols: 80, rows: 24 },
      createTrunkLinkSequencer(7), closedGate,
    )).toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(ownedState(node)).toBe(before);
  },
  'trunk/terminal.ts#buildTrunkTermOpened': ({ node }) => {
    const before = ownedState(node);
    const sequencer = createTrunkLinkSequencer(7);
    const openGate = { assertOpen: () => ({ ok: true } as const) };
    const built = buildTrunkTermOpened({
      sid: 'sess-2', generation: 7, incarnation: 1, status: 'open', latestSeq: 0, gap: false,
      modePrefix: 'observe', controllerEpoch: 1, holderKind: 'human', size: { cols: 80, rows: 24 },
    }, sequencer, openGate);
    expect(built.ok).toBe(true);
    expect(sequencer.next()).toBe(1);
    expect(buildTrunkTermOpened({
      sid: 'sess-2', generation: 7, incarnation: 1, status: 'open', latestSeq: 0, gap: false,
      modePrefix: 'observe', controllerEpoch: 1, holderKind: 'human', size: { cols: 80, rows: 24 },
    }, createTrunkLinkSequencer(7), closedGate)).toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(ownedState(node)).toBe(before);
  },
};

const derivedSurfaces = MODEL.derived.map((entry) => entry.surface).sort();
const classifiedSurfaces = Object.keys(CLASSIFIED).sort();

describe('RM-C §8 operational ownership closure', () => {
  it('derives every production consumer of the trunk surface, in every reference form', () => {
    // The inventory is the compiler-visible consumer set, not a directory
    // sample: the scan resolves static imports, re-exports, `import = require`,
    // dynamic `import()`, `require()` and `import()` types, plus the package
    // subpath that publishes trunk/index.ts.
    expect(MODEL.consumers.map((reference) =>
      `${reference.from} -> ${String(reference.target)}#${reference.names.join(',')} [${reference.form}]`)).toEqual([
      'workstation/catalogue-privacy/privacy.ts -> trunk/index.ts#sanitizeTrunkLabel,TrunkCatalogueSourceRow [static-import]',
      'workstation/catalogue-privacy/types.ts -> trunk/index.ts#TrunkCatalogueSourceRow [static-import]',
      'workstation/conversation/adapters/contract.ts -> trunk/index.ts#SxData,SxDelivery,SxPermission [static-import]',
      // Phone replies reuse the standard SX validation and canonical byte limit.
      'workstation/conversation/answers.ts -> trunk/index.ts#isSxRecord,TRUNK_DAY1_RECORD_MAX_BYTES,trunkRecordJcsBytes,SxDelivery,SxPermission [static-import]',
      'workstation/conversation/approval.ts -> trunk/index.ts#SxApproval [static-import]',
      // The change coordinator builds station replies and consumes orders using the shared wire contract.
      'workstation/conversation/claude-change.ts -> trunk/claude-change.ts#claudeLabels,claudeOff,ClaudeDoubt,ClaudeFinal,ClaudeName,ClaudeOrder,ClaudeRefusal,ClaudeState,ClaudeToken [static-import]',
      // Profile parsing uses the contract’s supported model names.
      'workstation/conversation/claude-profile.ts -> trunk/claude-change.ts#claudeNames,ClaudeName [static-import]',
      'workstation/conversation/claude-turns.ts -> trunk/index.ts#SxData [static-import]',
      'workstation/conversation/history.ts -> trunk/index.ts#validateTrunkEnvelope,trunkRecordJcsBytes,TRUNK_DAY1_RECORD_MAX_BYTES [static-import]',
      // Conversation ingress validates Claude frames before dispatch.
      'workstation/conversation/index.ts -> trunk/index.ts#isClaudeFrame,isSessionFileRequest,isSessionOptionsQuery,isSxRecord,isSxWatch,SessionFileRequest,SessionFilesOption [static-import]',
      'workstation/conversation/journal.ts -> trunk/index.ts#acceptsSxWatch,isSxRecord,SxPermission,SxQualification,SxWatch,TRUNK_DAY1_RECORD_MAX_BYTES,trunkRecordJcsBytes [static-import]',
      'workstation/conversation/session-file-text.ts -> trunk/index.ts#SESSION_FILE_TEXT_BYTES,TRUNK_TERM_IN_MAX_RAW_BYTES,SessionFileRefusal,SessionFileType [static-import]',
      // The session stream routes typed Claude queries and orders to the station coordinator.
      'workstation/conversation/stream.ts -> trunk/index.ts#ClaudeInbound,SxPermission,SxWatch [static-import]',
      'workstation/conversation/wait-notices.ts -> trunk/index.ts#SxPermission [static-import]',
      // Screen output validates outgoing station frames before publishing.
      'workstation/conversation/wire-screen.ts -> trunk/claude-change.ts#isClaudeFrame [static-import]',
      'workstation/conversation/wire-screen.ts -> trunk/index.ts#isSessionFileResponse,isSessionOptionsState,isSxRecord,sanitizeTrunkLabel,trunkLabelJcsBytes,trunkLabelUtf8Bytes,SxEvent [static-import]',
      'workstation/conversation/wire-text.ts -> trunk/index.ts#SxData,SxEvent [static-import]',
      'workstation/link/node-adapter.ts -> trunk/index.ts#createTrunkLinkOwner,TrunkAttachmentScope,TrunkInboundResult,TrunkLinkCapability,TrunkLinkOwner,TrunkLinkPhase,TrunkLinkTermination,TrunkOutboundResult,TrunkTransport [static-import]',
      'workstation/local/h2a/runtime/remote-agent/file-directory.ts -> trunk/index.ts#sessionFileId,sessionFileName [static-import]',
      'workstation/local/h2a/runtime/remote-agent/file-store.ts -> trunk/index.ts#SESSION_FILE_MAX_BYTES,SESSION_FILE_MAX_COUNT,SESSION_FILE_PIECE_BYTES,SESSION_IMAGE_MAX_BYTES,SessionFilePiece,SessionFileRefusal,SessionFileReply,SessionFileStart,SessionFileType [static-import]',
      'workstation/local/h2a/runtime/remote-agent/file-types.ts -> trunk/index.ts#SessionFileType [static-import]',
      // A phone: the desk checks each call with the shared bodies, and the list keeps to the shared names.
      'workstation/local/h2a/runtime/remote-agent/phone-auth.ts -> trunk/index.ts#PhoneArgs [static-import]',
      // Phone key checks use isPhoneBytes, which only inspects its argument.
      'workstation/local/h2a/runtime/remote-agent/phone-code.ts -> trunk/index.ts#isPhoneBytes [static-import]',
      'workstation/local/h2a/runtime/remote-agent/phone.ts -> trunk/index.ts#isPhoneReply,isPhoneRequest,PHONE_MAX_BYTES,PhoneArgs,PhoneCode,PhoneOp,PhoneReply,PhoneRow [static-import]',
      'workstation/local/h2a/runtime/remote-agent/share-all.ts -> trunk/index.ts#isPhoneName [static-import]',
      'workstation/local/h2a/runtime/remote-agent/terminal-bridge.ts -> trunk/index.ts#SESSION_FILE_MAX_BYTES,SESSION_FILE_MAX_COUNT,SessionFileReply,SessionFilesOption [static-import]',
      // Type only: the terminal input adapter uses the shared order, outcome and refusal types.
      'workstation/local/h2a/runtime/remote-agent/terminal-input.ts -> trunk/claude-change.ts#ClaudeFinal,ClaudeOrder,ClaudeRefusal [static-import]',
      // The trunk client recognizes validated Claude frames for relay.
      'workstation/local/h2a/runtime/remote-agent/trunk-client.ts -> trunk/claude-change.ts#isClaudeFrame [static-import]',
      'workstation/local/h2a/runtime/remote-agent/trunk-client.ts -> trunk/index.ts#PHONE_CALL_ID [static-import]',
      // The relay contract uses the shared frame validator and byte bounds; each only inspects its argument.
      'workstation/local/h2a/runtime/remote-agent/trunk-contract.ts -> trunk/claude-change.ts#CLAUDE_FRAME_BYTES,isClaudeFrame [static-import]',
      'workstation/local/h2a/runtime/remote-agent/trunk-contract.ts -> trunk/index.ts#PHONE_MAX_BYTES [static-import]',
      'workstation/local/h2a/runtime/remote-agent/types.ts -> trunk/index.ts#sessionFileId [static-import]',
      // The portfolio record keeps its names within the bounds of the row labels.
      'workstation/portfolio/record.ts -> trunk/index.ts#trunkLabelJcsBytes,trunkLabelUtf8Bytes,TRUNK_LABEL_MAX_JCS_BYTES,TRUNK_LABEL_MAX_UTF8_BYTES [static-import]',
      // The picker maps terminal rows to the contract’s model names and effort tokens.
      'workstation/terminal/claude-picker.ts -> trunk/claude-change.ts#claudeLabels,claudeNames,ClaudeName,ClaudeToken [static-import]',
    ]);
    // A reference that looks operational must resolve; a broken one is a hole.
    expect(MODEL.unresolved.map((reference) =>
      `${reference.from} -> ${reference.specifier} [${reference.form}]`)).toEqual([]);
    for (const reference of MODEL.consumers) {
      expect([...ENTRY_POINTS], reference.from).toContain(reference.target);
    }
  });

  it('classifies every derived mutator and fails closed on an unlisted surface', () => {
    // Neither side may drift: a derived member with no classification line and
    // a classification line with no derived member both fail here.
    expect(classifiedSurfaces).toEqual(derivedSurfaces);
    for (const entry of MODEL.derived) {
      const kind = CLASSIFIED[entry.surface];
      expect(kind, entry.surface).toBeDefined();
      if (kind === 'detached') {
        expect(entry.scope, entry.surface).toBe('detached');
      } else {
        expect(entry.scope, entry.surface).toBe('generation');
      }
      if (kind === 'owner-transient') {
        expect([...entry.ownerWrites].sort(), entry.surface)
          .toEqual(['commandSampleAt', 'inCommand']);
      }
      if (kind === 'owner-path-read') {
        expect(entry.ownerWrites, entry.surface).toEqual([]);
      }
      if (kind === 'owner-command' || kind === 'owner-held') {
        expect(PROBES[entry.surface], `missing ownership probe: ${entry.surface}`).toBeTypeOf('function');
      }
    }
    // A detached surface must not even be imported by the owner module: that
    // is the structural claim that makes it non-generation-scoped, and it is
    // checked against the source text rather than the derivation's call graph.
    const ownerSource = readFileSync(join(SRC, 'trunk/link.ts'), 'utf8');
    const imported = [...ownerSource.matchAll(/import\s*\{([^}]*)\}\s*from/g)]
      .flatMap((match) => (match[1] as string).split(','))
      .map((name) => name.replace(/\s|\btype\b/g, ''))
      .filter((name) => name.length > 0);
    for (const entry of MODEL.derived) {
      if (CLASSIFIED[entry.surface] !== 'detached' || entry.factory === null) continue;
      expect(imported, entry.surface).not.toContain(entry.factory);
    }
  });

  it('refuses every non-owner path of every owner-command and owner-held member', () => {
    const context = { node: activeNode(), app: activeApp() };
    const surfaces = MODEL.derived
      .map((entry) => entry.surface)
      .filter((surface) => {
        const kind = CLASSIFIED[surface];
        return kind === 'owner-command' || kind === 'owner-held' || kind === 'owner-transient';
      });
    // Every failing member is reported, so one bypass cannot hide behind the
    // first assertion that happens to run before it.
    const failures: string[] = [];
    for (const surface of surfaces) {
      const probe = PROBES[surface];
      if (typeof probe !== 'function') {
        failures.push(`${surface}: no ownership probe`);
        continue;
      }
      try {
        (probe as (value: typeof context) => void)(context);
      } catch (error) {
        failures.push(`${surface}: ${String(error)}`);
      }
    }
    expect(failures).toEqual([]);
  });

  it('refuses generation transitions on the lane and retirement on the receiver surface', () => {
    const node = activeNode();
    const lane = createTrunkCreditLane({
      hopId: 'h', direction: 'node-to-app', ch: 1, linkGeneration: 1, attachmentKey: 'k',
      sSequencer: createTrunkLinkSequencer(1), activationGate: closedGate,
    });
    expect(() => lane.reconnect(2)).toThrow(/belong to the trunk link/);
    const app = activeApp();
    const surface = app.attachCatalogue({ nodeId: 'node-1' });
    expect(() => surface.retire()).toThrow(/belongs to the trunk link/);
    expect(() => surface.reset()).toThrow(/belongs to the trunk link/);
    // The standalone activation gate is detached from the owner: opening it
    // moves nothing the owner reports.
    const gate = createTrunkActivationGate();
    const before = ownedState(node);
    gate.arm();
    expect(gate.activate()).toBe(true);
    expect(gate.isOpen()).toBe(true);
    expect(ownedState(node)).toBe(before);
  });
});
