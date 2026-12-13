// §8 acceptance (round 8, DECISION-F-r8.md item 2) — the per-member contract
// of `TrunkLinkOwner` and the machinery that checks it. This is the evidence
// for the merge criterion; the syntactic module-scope scan that stays in
// `trunk-capability-confinement.spec.ts` is only a tripwire.
//
// The contract is deliberately member-by-member and fail-closed:
//
//   * The member inventory is read from the DECLARED `TrunkLinkOwner`
//     interface, not from the runtime object and not from a hand-written list.
//     Every declared member must have exactly one entry in `MEMBERS`, and a
//     member shape the contract cannot classify (a data property, a call or
//     index signature) fails the inventory instead of being skipped.
//   * Every member is invoked with representative arguments for BOTH endpoint
//     roles, including the parameterized accessors and commands. A required
//     parameter is one without `?` and without an initializer; a rest
//     parameter is not required.
//   * A result must be a primitive, a deeply frozen plain-data graph, or a
//     frozen capability object. The graph walk covers symbol and
//     non-enumerable keys, rejects accessor properties (a frozen getter is
//     still a live view, not a copy), rejects `Map`/`Set` and every non-plain
//     object or array element function (freezing those protects nothing), and
//     accepts a function only as an own data property of a frozen plain
//     object — the capability shape.
//   * A mutation attempt on the returned handout must never move the next
//     read. The comparison read is taken BEFORE the mutation, which is the
//     ordering the round-7 prover got wrong, and it covers both the member's
//     own next read (for read-only members) and the owner's full observable
//     state (for every member).
//
// What this does NOT prove, on purpose: it cannot inspect a closure body, so
// "the capability's methods route mutation through the owner" stays a design
// property of `trunk/link.ts`, checked by review. What it does prove is
// structural: no member hands out a live internal record, a writable copy, an
// opaque container or a bare closure.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import {
  buildTrunkCatalogueSnapshot, type TrunkCatalogueSourceRow,
} from '../../src/trunk/catalogue.js';
import type { RemoteCreditGrant } from '../../src/trunk/index.js';
import {
  RELAY_LINK_MAX_FRAMES, RELAY_LINK_MAX_PAYLOAD_BYTES,
} from '../../src/sessions/relay-credit.js';
import type {
  TrunkLinkCapability,
  TrunkLinkOwner,
  TrunkLinkTerminalBindRequest,
  TrunkLinkTerminalOpen,
  TrunkLinkTerminalReopen,
  TrunkLinkTerminalResume,
  TrunkTerminalHandle,
} from '../../src/trunk/link.js';
import {
  TRUNK_TEST_ATTACHMENT, activateTrunkApp, activateTrunkLink, createTrunkTestLink,
} from './link-testkit.js';

const LINK_SOURCE = join(dirname(fileURLToPath(import.meta.url)), '../../src/trunk/link.ts');

export type Role = 'node' | 'app';
export const ROLES: readonly Role[] = ['node', 'app'];

/** A value no frozen graph can hold: every write attempt of the probe uses it. */
const MUTANT = 'mutated-by-the-contract-probe';

/** The shape of one declared member, as the source declares it. */
export interface DeclaredMember {
  readonly name: string;
  /** Length of the positional prefix through the last required parameter. */
  readonly required: number;
  readonly rest: boolean;
}

/**
 * The declared members of `TrunkLinkOwner`, read from the source. A member
 * shape this contract cannot classify fails closed: a data property, an index
 * signature or a call signature would be a state handout outside the method
 * surface.
 */
export const declaredOwnerMembers = (source = readFileSync(LINK_SOURCE, 'utf8')): DeclaredMember[] => {
  const file = ts.createSourceFile(
    LINK_SOURCE, source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS,
  );
  for (const statement of file.statements) {
    if (!ts.isInterfaceDeclaration(statement) || statement.name.text !== 'TrunkLinkOwner') continue;
    return statement.members.map((member) => {
      if (!ts.isMethodSignature(member)) {
        throw new Error(`unclassified TrunkLinkOwner member: ${member.getText(file)}`);
      }
      const rest = member.parameters.some((parameter) => parameter.dotDotDotToken !== undefined);
      const required = member.parameters.reduce((length, parameter, index) =>
        parameter.dotDotDotToken === undefined
        && parameter.questionToken === undefined
        && parameter.initializer === undefined ? index + 1 : length, 0);
      return { name: member.name.getText(file), required, rest };
    });
  }
  throw new Error('TrunkLinkOwner interface not found in trunk/link.ts');
};

export const hasRequiredArguments = (member: DeclaredMember, args: readonly unknown[]): boolean =>
  args.length >= member.required;

export type Outcome = 'success' | 'refusal' | 'null';

export interface CallContract {
  readonly expected: Outcome | Readonly<Record<Role, Outcome>>;
  /**
   * True for a read-only member: invoking it twice is comparable, so the
   * contract can compare the member's own next read before/after a mutation.
   * A command consumes a sequence slot or advances the generation, so its
   * comparison uses the sampled owner state.
   */
  readonly repeatable: boolean;
  /** Comparable view for a repeated call that deliberately issues fresh methods. */
  readonly readView?: (value: unknown) => unknown;
  /** The documented role refusal of a member that only one endpoint may use. */
  readonly refusal?: (error: unknown) => boolean;
  /** Refusals encoded as a primitive rather than `{ ok: false }`. */
  readonly refusalResult?: false | string;
  readonly returnsVoid?: true;
}

export interface MemberContract extends CallContract {
  readonly args: (fixture: OwnerFixture) => readonly unknown[];
}

export const returnedOutcome = (value: unknown, contract: CallContract): Outcome | 'unexpected undefined' => {
  if (value === undefined) return contract.returnsVoid === true ? 'success' : 'unexpected undefined';
  if (value === null) return 'null';
  if (value === contract.refusalResult) return 'refusal';
  if (typeof value === 'object' && Object.getOwnPropertyDescriptor(value, 'ok')?.value === false) return 'refusal';
  return 'success';
};

/** A prepared owner: active, one bound terminal channel, one catalogue ledger. */
export interface OwnerFixture {
  readonly owner: TrunkLinkOwner;
  readonly role: Role;
  readonly outbound: 'node-to-app' | 'app-to-node';
  readonly lifecycleCapability: TrunkLinkCapability;
  readonly terminalCapability: TrunkLinkCapability;
  readonly creditCapability: TrunkLinkCapability;
  readonly handle: TrunkTerminalHandle;
  readonly grant: RemoteCreditGrant;
  readonly bindRequest: TrunkLinkTerminalBindRequest;
  readonly opened: TrunkLinkTerminalOpen;
  readonly reopened: TrunkLinkTerminalReopen;
  readonly resume: TrunkLinkTerminalResume;
}

const ISO = '2026-12-11T00:00:00.000Z';

const catalogueRow = (sid: string): TrunkCatalogueSourceRow => ({
  sid,
  name: `name-${sid}`,
  workspaceLabel: `ws-${sid}`,
  cliHost: 'cli-1',
  workStatus: '_working',
  terminalHost: 'node-1',
  startedAt: ISO,
});

/** The next `s` this hop expects inbound (§7.1): node→app for the app, app→node for the node. */
export const nextInbound = (owner: TrunkLinkOwner): number =>
  owner.snapshot().sequences[owner.role() === 'node' ? 'app-to-node' : 'node-to-app'];

export const catalogueRecords = (owner: TrunkLinkOwner): readonly Record<string, unknown>[] => {
  const built = buildTrunkCatalogueSnapshot({
    nodeId: 'node-1', snapId: 'snap-1', rows: [catalogueRow('sess-1')], catSeq: 1, s: nextInbound(owner),
  });
  if (!built.ok) throw new Error(`expected a catalogue snapshot: ${built.code}`);
  return built.records;
};

/**
 * An activated owner of one role, with the ambient state every representative
 * argument needs: a committed catalogue slice on the app hop, a confirmed-free
 * terminal allocation on ch = 2 (sid `sess-1`) and the catalogue credit ledger
 * of ch = 1. `attachReceiver: false` leaves the app catalogue receiver free for
 * the `attachCatalogue` member itself.
 */
export const prepareOwner = (role: Role, options: { readonly attachReceiver?: boolean } = {}): OwnerFixture => {
  const owner = createTrunkTestLink({
    attachment: TRUNK_TEST_ATTACHMENT,
    authorizedNodes: ['node-1', 'node-2'],
    role,
    now: () => 2_000_000,
    deadlineMs: 15_000,
  });
  if (role === 'node') activateTrunkLink(owner); else activateTrunkApp(owner);
  const outbound = role === 'node' ? 'node-to-app' : 'app-to-node';
  if (role === 'node') {
    const ack = owner.dispatchInbound(owner.transport(), {
      v: 1, t: 'prop.ack', ch: 0, s: nextInbound(owner), xferId: 'xfer-1', status: 'accepted', reason: '',
    });
    if (!ack.ok) throw new Error(`expected a propagation acknowledgement: ${ack.code}`);
  }
  if (role === 'app' && options.attachReceiver !== false) {
    owner.attachCatalogue({ nodeId: 'node-1' });
    for (const record of catalogueRecords(owner)) {
      const staged = owner.dispatchInbound(owner.transport(), record);
      if (!staged.ok) throw new Error(`expected catalogue initialization: ${staged.code}`);
    }
    if (owner.catalogueSlice('node-1')?.rows[0]?.sid !== 'sess-1') {
      throw new Error('expected a populated catalogue slice');
    }
  }
  const terminalCapability = owner.issueCapability({ purpose: 'terminal', direction: outbound });
  const bound = owner.bindTerminal(terminalCapability, {
    attachment: TRUNK_TEST_ATTACHMENT, sid: 'sess-1', nodeId: 'node-1', ch: 2,
  });
  if (!bound.ok) throw new Error(`expected a terminal binding: ${bound.code}`);
  // §4.2: only the sending hop keeps a ledger; the app hop grants and holds none.
  const creditCapability = role === 'node'
    ? owner.issueCapability({ purpose: 'credit-lane', direction: 'node-to-app', channel: 1 })
    : owner.issueCapability({ purpose: 'lifecycle', direction: 'app-to-node' });
  // A representative grant for this role: the next revision of the ledger the
  // owner actually holds, so `applyCredit` is sampled on its accepted path.
  const ledger = owner.creditLedger(1, 'node-to-app');
  return {
    owner,
    role,
    outbound,
    lifecycleCapability: owner.issueCapability({ purpose: 'lifecycle', direction: outbound }),
    terminalCapability,
    creditCapability,
    handle: bound.handle,
    grant: {
      hopId: `trunk:${TRUNK_TEST_ATTACHMENT.enrolmentRef}`,
      direction: 'node-to-app',
      ch: 1,
      linkGeneration: owner.generation(),
      creditRevision: (ledger?.creditRevision ?? 1) + 1,
      receivedThroughSeq: ledger?.receivedThroughSeq ?? 0,
      receivedThroughBytes: ledger?.receivedThroughBytes ?? 0,
      sendLimitSeq: ledger?.sendLimitSeq ?? RELAY_LINK_MAX_FRAMES,
      sendLimitBytes: ledger?.sendLimitBytes ?? RELAY_LINK_MAX_PAYLOAD_BYTES,
    },
    bindRequest: { attachment: TRUNK_TEST_ATTACHMENT, sid: 'sess-9', nodeId: 'node-1', ch: 3 },
    opened: {
      generation: 4,
      incarnation: 7,
      status: 'open',
      latestSeq: 12,
      gap: false,
      modePrefix: '',
      controllerEpoch: 0,
      holderKind: 'none',
      size: { cols: 80, rows: 24 },
    },
    reopened: { mode: 'observe', afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24 },
    resume: {
      sid: 'sess-2',
      ch: 3,
      nodeId: 'node-1',
      mode: 'observe',
      afterSeq: null,
      receivedSegBytes: 0,
      cols: 80,
      rows: 24,
      generation: 4,
      incarnation: 7,
      epoch: null,
      lastAckedInSeq: 0,
    },
  };
};

/**
 * Every declared member with its representative arguments. Keyed by the exact
 * declared name so a renamed or added member fails the inventory rather than
 * silently escaping the contract.
 */
export const MEMBERS: Readonly<Record<string, MemberContract>> = {
  operations: { args: () => [], repeatable: true, expected: 'success' },
  attachment: { args: () => [], repeatable: true, expected: 'success' },
  authorizedNodes: { args: () => [], repeatable: true, expected: 'success' },
  isNodeAuthorized: { args: () => ['node-1'], repeatable: true, expected: 'success' },
  generation: { args: () => [], repeatable: true, expected: 'success' },
  role: { args: () => [], repeatable: true, expected: 'success' },
  phase: { args: () => [], repeatable: true, expected: 'success' },
  syncGeneration: { args: () => [], repeatable: true, expected: 'success' },
  deadlineAt: { args: () => [], repeatable: true, expected: 'null' },
  snapshot: { args: () => [], repeatable: true, expected: 'success' },
  transport: { args: () => [], repeatable: true, expected: 'success' },
  lifecycleToken: { args: () => [], repeatable: true, expected: 'success' },
  beginGeneration: {
    args: (fixture) => [fixture.owner.generation() + 1, fixture.owner.lifecycleToken()],
    repeatable: false,
    expected: 'success',
  },
  issueCapability: {
    args: (fixture) => [{ purpose: 'lifecycle', direction: fixture.outbound }],
    repeatable: true,
    expected: 'success',
    // Each issuance creates new closures. Compare the own data and callable slots.
    readView: (value) => Reflect.ownKeys(value as object).map((key) => {
      const property: unknown = Object.getOwnPropertyDescriptor(value, key)?.value;
      return typeof property === 'function' ? [key, 'method'] : [key, 'data', property];
    }),
  },
  bindTerminal: {
    args: (fixture) => [fixture.terminalCapability, fixture.bindRequest], repeatable: false, expected: 'success',
  },
  binding: { args: () => [2], repeatable: true, expected: 'success' },
  bindingForSid: { args: () => ['sess-1'], repeatable: true, expected: 'success' },
  openTerminal: {
    args: (fixture) => [fixture.terminalCapability, fixture.handle, fixture.opened],
    repeatable: false, expected: { node: 'success', app: 'refusal' },
  },
  reopenTerminal: {
    args: (fixture) => [fixture.terminalCapability, fixture.handle, fixture.reopened],
    repeatable: false, expected: { node: 'refusal', app: 'success' },
  },
  closeTerminal: {
    args: (fixture) => [fixture.terminalCapability, fixture.handle, {}], repeatable: false, expected: 'success',
  },
  creditLedger: { args: () => [1, 'node-to-app'], repeatable: true, expected: { node: 'success', app: 'null' } },
  applyCredit: {
    args: (fixture) => [fixture.creditCapability, fixture.grant], repeatable: false,
    expected: { node: 'success', app: 'refusal' }, refusalResult: 'relay_frame_conflict',
  },
  translateResume: {
    args: (fixture) => [fixture.terminalCapability, fixture.resume],
    repeatable: false, expected: { node: 'refusal', app: 'success' },
  },
  assertActive: { args: () => [], repeatable: true, expected: 'success' },
  dispatchInbound: {
    args: (fixture) => [fixture.owner.transport(), { v: 1, t: 'ping', ch: 0, s: nextInbound(fixture.owner) }],
    repeatable: false, expected: 'success',
  },
  dispatchOutbound: {
    args: (fixture) => [fixture.lifecycleCapability, { v: 1, t: 'ping', ch: 0 }],
    repeatable: false, expected: 'success',
  },
  attachCatalogue: {
    args: () => [{ nodeId: 'node-1', snapshotMaxJcsBytes: 8_192, onTruncatedRows: () => undefined }],
    repeatable: false, expected: { node: 'refusal', app: 'success' },
    // §4.3: one app link receiver; the node hop never installs one.
    refusal: (error) => error instanceof RangeError,
  },
  catalogueSlice: { args: () => ['node-1'], repeatable: true, expected: { node: 'null', app: 'success' } },
  catalogueSliceFor: {
    args: () => [TRUNK_TEST_ATTACHMENT, 'node-1'], repeatable: true, expected: { node: 'null', app: 'success' },
  },
  watching: { args: () => [], repeatable: true, expected: 'success' },
  instanceStatus: { args: () => ['inst-1'], repeatable: true, expected: 'null' },
  instanceNonce: { args: () => [], repeatable: true, expected: 'success' },
  propagationFence: { args: () => [], repeatable: true, expected: 'null' },
  propagationAck: { args: () => ['xfer-1'], repeatable: true, expected: { node: 'success', app: 'null' } },
  expireIfDue: {
    args: (fixture) => [{ generation: fixture.owner.generation(), syncGeneration: null }],
    repeatable: false, expected: 'refusal', refusalResult: false,
  },
  admittedOutbound: { args: () => [], repeatable: true, expected: 'success' },
  settleOutbound: {
    args: (fixture) => [fixture.owner.transport(), fixture.owner.admittedOutbound()[0] ?? {}, true],
    repeatable: false, expected: 'success', refusalResult: false,
  },
  terminate: {
    args: (fixture) => ['bye', { lifecycleToken: fixture.owner.lifecycleToken() }],
    repeatable: false, expected: 'success', returnsVoid: true,
  },
  termination: { args: () => [], repeatable: true, expected: 'null' },
};

export interface CapabilitySurface {
  readonly property?: 'handle';
  readonly methods: readonly string[];
}

const TERMINAL_HANDLE = { property: 'handle', methods: ['isCurrent', 'state', 'channel'] } as const;

/** Successful results that carry methods, at the root or under the named own property. */
export const CAPABILITY_SURFACES = {
  operations: { methods: ['dispatchOutbound', 'bindTerminal', 'openTerminal', 'reopenTerminal', 'closeTerminal', 'translateResume'] },
  issueCapability: { methods: ['peek', 'generation', 'assertOpen', 'assertActive', 'attachment', 'isNodeAuthorized', 'snapshot'] },
  attachCatalogue: { methods: ['stage', 'slice', 'sliceFor', 'retire', 'reset'] },
  bindTerminal: TERMINAL_HANDLE,
  translateResume: TERMINAL_HANDLE,
} as const satisfies Partial<Record<keyof TrunkLinkOwner, CapabilitySurface>>;

export const capabilitySurface = (member: string): CapabilitySurface | undefined =>
  Object.hasOwn(CAPABILITY_SURFACES, member) ? CAPABILITY_SURFACES[member as keyof typeof CAPABILITY_SURFACES] : undefined;

/** Containers whose freeze protects nothing: their mutable state is internal. */
const OPAQUE = new Map<string, (value: object) => boolean>([
  ['Map', (value) => value instanceof Map],
  ['Set', (value) => value instanceof Set],
  ['WeakMap', (value) => value instanceof WeakMap],
  ['WeakSet', (value) => value instanceof WeakSet],
  ['Date', (value) => value instanceof Date],
  ['RegExp', (value) => value instanceof RegExp],
  ['ArrayBuffer', (value) => ArrayBuffer.isView(value) || value instanceof ArrayBuffer],
]);

const describePrototype = (value: object): string =>
  Object.getPrototypeOf(value)?.constructor?.name ?? 'null';

const walkHandout = (
  value: unknown, path: string, ancestors: Set<object>, surface?: CapabilitySurface,
): string[] => {
  if (surface !== undefined && (value === null || typeof value !== 'object' || Array.isArray(value))) {
    return [`${path}: expected an object carrying a capability`];
  }
  if (value === null || value === undefined) return [];
  const type = typeof value;
  if (type === 'string' || type === 'number' || type === 'boolean' || type === 'bigint') return [];
  if (type === 'symbol') return [`${path}: a symbol is handed out`];
  if (type === 'function') {
    return [`${path}: a function outside a declared capability method`];
  }
  const object = value as object;
  if (ancestors.has(object)) return [`${path}: a cycle`];
  for (const [name, matches] of OPAQUE) {
    if (matches(object)) return [`${path}: a ${name} at any depth is opaque to freezing`];
  }
  const failures: string[] = [];
  const array = Array.isArray(object);
  const prototype = Object.getPrototypeOf(object);
  if (!array && prototype !== Object.prototype && prototype !== null) {
    return [`${path}: ${describePrototype(object)} is not plain data`];
  }
  if (array && prototype !== Array.prototype) failures.push(`${path}: an array with a foreign prototype`);
  if (!Object.isFrozen(object)) failures.push(`${path}: not frozen`);
  if (Object.isExtensible(object)) failures.push(`${path}: still extensible`);
  const methods = surface?.property === undefined ? surface?.methods : undefined;
  for (const method of methods ?? []) {
    if (typeof Object.getOwnPropertyDescriptor(object, method)?.value !== 'function') {
      failures.push(`${path}.${method}: expected an own callable method`);
    }
  }
  if (surface?.property !== undefined && !Object.hasOwn(object, surface.property)) {
    failures.push(`${path}.${surface.property}: missing capability`);
  }
  ancestors.add(object);
  for (const key of Reflect.ownKeys(object)) {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    const child = `${path}.${String(key)}`;
    if (descriptor === undefined) {
      failures.push(`${child}: no property descriptor`);
      continue;
    }
    if (key === 'length' && array) {
      if (descriptor.writable === true) failures.push(`${path}: a writable length`);
      continue;
    }
    if (!('value' in descriptor)) {
      failures.push(`${child}: an accessor property`);
      continue;
    }
    if (typeof key === 'string' && methods?.includes(key) && typeof descriptor.value === 'function') continue;
    const nestedSurface = surface !== undefined && key === surface.property ? { methods: surface.methods } : undefined;
    failures.push(...walkHandout(descriptor.value, child, ancestors, nestedSurface));
  }
  ancestors.delete(object);
  return failures;
};

/** The contract violations of one handed-out value, at every reachable data key. */
export const contractViolations = (value: unknown, surface?: CapabilitySurface): string[] =>
  walkHandout(value, 'result', new Set(), surface);

/**
 * Probe the handout's data with assignment,
 * `defineProperty`, `delete`, prototype replacement, array growth and
 * truncation, at every reachable key including symbol and non-enumerable ones.
 * A frozen graph refuses all of them; an unfrozen alias of internal state does
 * not, which is what the caller of this probe then observes on the next read.
 */
export const attemptMutation = (value: unknown, seen = new Set<unknown>()): void => {
  if (typeof value !== 'object' || value === null || seen.has(value)) return;
  seen.add(value);
  const object = value as Record<PropertyKey, unknown>;
  for (const key of Reflect.ownKeys(object)) {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    if (descriptor === undefined || !('value' in descriptor)) continue;
    try { object[key] = MUTANT; } catch { /* frozen: the intended refusal */ }
    try {
      Object.defineProperty(object, key, { value: MUTANT, configurable: true, writable: true });
    } catch { /* frozen: the intended refusal */ }
    try { Reflect.deleteProperty(object, key); } catch { /* frozen: the intended refusal */ }
    attemptMutation(descriptor.value, seen);
  }
  if (Array.isArray(object)) {
    try { object.push(MUTANT); } catch { /* frozen: the intended refusal */ }
    try { object.length = 0; } catch { /* frozen: the intended refusal */ }
  }
  try { Object.setPrototypeOf(object, null); } catch { /* frozen: the intended refusal */ }
};

/**
 * Read-only sample of observable state for the representative fixtures,
 * including selected channels, sessions, nodes and transfer identifiers.
 */
export const ownerStateView = (owner: TrunkLinkOwner): unknown => ({
  attachment: owner.attachment(),
  authorizedNodes: owner.authorizedNodes(),
  generation: owner.generation(),
  role: owner.role(),
  phase: owner.phase(),
  syncGeneration: owner.syncGeneration(),
  deadlineAt: owner.deadlineAt(),
  snapshot: owner.snapshot(),
  transport: owner.transport(),
  lifecycleToken: owner.lifecycleToken(),
  active: owner.assertActive(),
  admitted: owner.admittedOutbound(),
  bindings: [0, 1, 2, 3].map((ch) => owner.binding(ch)),
  bindingsBySid: ['sess-1', 'sess-2', 'sess-9'].map((sid) => owner.bindingForSid(sid)),
  ledgers: [0, 1, 2, 3].flatMap((ch) => [
    owner.creditLedger(ch, 'node-to-app'), owner.creditLedger(ch, 'app-to-node'),
  ]),
  slices: ['node-1', 'node-2'].map((nodeId) => owner.catalogueSlice(nodeId)),
  slicesFor: ['node-1', 'node-2'].map((nodeId) => owner.catalogueSliceFor(owner.attachment(), nodeId)),
  watching: owner.watching(),
  instanceStatus: owner.instanceStatus('inst-1'),
  instanceNonce: owner.instanceNonce(),
  propagationFence: owner.propagationFence(),
  propagationAck: owner.propagationAck('xfer-1'),
  termination: owner.termination(),
});

const functionIds = new WeakMap<object, number>();
let nextFunctionId = 0;
const symbolIds = new Map<symbol, number>();

/** Record own keys (including extra array properties) and stable callable identity. */
export const fingerprint = (value: unknown): string => {
  const ancestors = new Set<object>();
  const encode = (current: unknown): unknown => {
    if (typeof current === 'function') {
      const id = functionIds.get(current) ?? ++nextFunctionId;
      functionIds.set(current, id);
      return ['function', id];
    }
    if (typeof current === 'symbol') {
      const id = symbolIds.get(current) ?? symbolIds.size + 1;
      symbolIds.set(current, id);
      return ['symbol', id];
    }
    if (typeof current === 'bigint') return ['bigint', String(current)];
    if (typeof current === 'number') return ['number', Object.is(current, -0) ? '-0' : String(current)];
    if (current === undefined) return ['undefined'];
    if (current === null || typeof current !== 'object') return current;
    if (ancestors.has(current)) return ['cycle'];
    ancestors.add(current);
    const entries = Reflect.ownKeys(current).map((key) => {
      const descriptor = Object.getOwnPropertyDescriptor(current, key);
      const encodedKey = encode(key);
      return descriptor !== undefined && 'value' in descriptor
        ? [encodedKey, 'data', encode(descriptor.value)]
        : [encodedKey, 'accessor'];
    });
    ancestors.delete(current);
    const kind = Array.isArray(current) ? 'array' : Object.getPrototypeOf(current) === null ? 'null-prototype' : 'object';
    return [kind, entries];
  };
  return JSON.stringify(encode(value));
};
