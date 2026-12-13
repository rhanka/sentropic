// The §8 fixtures exercise every TrunkLinkOwner member on both endpoint roles.
// The declared interface, fixture table and runtime owner must agree on the
// member inventory. The fixtures check representative outcomes, returned data,
// declared capabilities and the effect of attempted data writes on sampled reads.
//
// The module-scope scans flag selected syntactic write forms as tripwires.
// They cannot see aliases, helper closures or captured state.
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import ts from 'typescript';
import type { TrunkCatalogueSlice } from '../../src/trunk/catalogue.js';
import type { TrunkLinkOwner } from '../../src/trunk/link.js';
import { buildSurfaceModel } from './trunk-surface-model.js';
import {
  CAPABILITY_SURFACES, MEMBERS, ROLES, attemptMutation, capabilitySurface, catalogueRecords, contractViolations,
  declaredOwnerMembers, fingerprint, hasRequiredArguments, ownerStateView, prepareOwner, returnedOutcome,
  type CallContract, type CapabilitySurface,
} from './trunk-owner-contract.js';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '../../src');
const TRUNK = join(SRC, 'trunk');
const MODEL = buildSurfaceModel();

/**
 * Methods that mutate their receiver. A call to one of them on a module-scope
 * binding is a write to shared state, whatever the callee returns.
 */
const MUTATORS = new Set([
  'set', 'add', 'delete', 'clear', 'push', 'pop', 'shift', 'unshift', 'splice',
  'sort', 'reverse', 'fill', 'copyWithin',
]);

/** Static writers that mutate their first argument instead of a receiver. */
const FIRST_ARGUMENT_WRITERS: Record<string, ReadonlySet<string>> = {
  Object: new Set(['assign', 'defineProperty', 'defineProperties', 'setPrototypeOf']),
  Reflect: new Set(['set', 'defineProperty', 'deleteProperty', 'setPrototypeOf']),
};

/** Roots that no operational module may write: they are shared process state. */
const SHARED_ROOTS = new Set(['globalThis', 'global', 'window', 'self']);

const parse = (path: string): ts.SourceFile => ts.createSourceFile(
  path, readFileSync(path, 'utf8'), ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS,
);

const trunkModules = (): string[] => readdirSync(TRUNK)
  .filter((name) => name.endsWith('.ts') && !name.endsWith('.d.ts'))
  .sort();

const bindingNames = (name: ts.BindingName): string[] => {
  if (ts.isIdentifier(name)) return [name.text];
  return name.elements.flatMap((element) => (ts.isBindingElement(element) ? bindingNames(element.name) : []));
};

/** Every binding a module surface declares: exactly what an importer can reach. */
const moduleScopeNames = (file: ts.SourceFile): Set<string> => {
  const names = new Set<string>();
  for (const statement of file.statements) {
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        for (const name of bindingNames(declaration.name)) names.add(name);
      }
    } else if (ts.isFunctionDeclaration(statement) && statement.name !== undefined) {
      names.add(statement.name.text);
    } else if (ts.isClassDeclaration(statement) && statement.name !== undefined) {
      names.add(statement.name.text);
    }
  }
  return names;
};

/** The written binding of an expression, through property and element access. */
const baseIdentifier = (expression: ts.Expression): string | null => {
  let current: ts.Expression = expression;
  for (;;) {
    if (ts.isPropertyAccessExpression(current)
      || ts.isElementAccessExpression(current)
      || ts.isParenthesizedExpression(current)
      || ts.isNonNullExpression(current)) {
      current = current.expression;
      continue;
    }
    break;
  }
  return ts.isIdentifier(current) ? current.text : null;
};

const isAssignment = (kind: ts.SyntaxKind): boolean =>
  kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment;

/** Every write one module performs on a name another module can also see. */
const writesIn = (file: ts.SourceFile, module: string, scope: ReadonlySet<string>): string[] => {
  const out: string[] = [];
  const record = (name: string | null, form: string): void => {
    if (name === null) return;
    if (scope.has(name) || SHARED_ROOTS.has(name)) out.push(`trunk/${module}#${name} [${form}]`);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node) && isAssignment(node.operatorToken.kind)) {
      record(baseIdentifier(node.left), `assign ${node.left.getText(file)}`);
    } else if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node))
      && (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)) {
      record(baseIdentifier(node.operand), 'update');
    } else if (ts.isDeleteExpression(node)) {
      record(baseIdentifier(node.expression), `delete ${node.expression.getText(file)}`);
    } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const receiver = baseIdentifier(node.expression.expression);
      const method = node.expression.name.text;
      if (receiver !== null && scope.has(receiver) && MUTATORS.has(method)) {
        record(receiver, `call ${method}`);
      }
      const writers = receiver === null ? undefined : FIRST_ARGUMENT_WRITERS[receiver];
      const target = node.arguments[0];
      if (writers?.has(method) === true && target !== undefined) {
        record(baseIdentifier(target), `${receiver as string}.${method}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return out;
};

const moduleScope = trunkModules().map((module) => ({ module, file: parse(join(TRUNK, module)) }));

const declared = declaredOwnerMembers();
const declaredNames = declared.map((member) => member.name).sort();

const invokeMember = (receiver: object, name: string, args: readonly unknown[]): unknown =>
  (receiver as Record<string, (...supplied: unknown[]) => unknown>)[name](...args);

const mutationViolations = (
  handout: unknown,
  state: () => unknown,
  read?: () => unknown,
): string[] => {
  const stateBefore = fingerprint(state());
  const readBefore = read === undefined ? undefined : fingerprint(read());
  attemptMutation(handout);
  const failures: string[] = [];
  if (fingerprint(state()) !== stateBefore) {
    failures.push('mutating the handout moved sampled owner state');
  }
  if (read !== undefined && fingerprint(read()) !== readBefore) {
    failures.push("the member's next read differs after mutating its handout");
  }
  return failures;
};

const callViolations = (
  invoke: () => unknown, owner: TrunkLinkOwner, contract: CallContract, surface?: CapabilitySurface,
): string[] => {
  const expected = typeof contract.expected === 'string' ? contract.expected : contract.expected[owner.role()];
  let handout: unknown;
  try {
    handout = invoke();
  } catch (error) {
    if (expected === 'refusal' && contract.refusal?.(error) === true) return [];
    return [`expected ${expected}, threw ${String(error)}`];
  }
  const actual = returnedOutcome(handout, contract);
  const failures = contractViolations(handout, actual === 'success' ? surface : undefined);
  if (expected === 'refusal' && contract.refusal !== undefined) {
    failures.push(`expected the documented thrown refusal, returned ${actual}`);
  } else if (actual !== expected) {
    failures.push(`expected ${expected}, got ${actual}`);
  }
  const { readView } = contract;
  const read = readView === undefined ? invoke : () => {
    const next = invoke();
    return returnedOutcome(next, contract) === 'success' ? readView(next) : next;
  };
  return failures.concat(mutationViolations(handout, () => ownerStateView(owner), contract.repeatable ? read : undefined));
};

describe('RM-C §8 owner confinement contract', () => {
  it('pins the declared interface, the contract table and the runtime surface together', () => {
    expect(declaredNames.length).toBeGreaterThan(0);
    // Fail closed in both directions: a declared member without a contract
    // entry is a member nobody checked, and a contract entry without a declared
    // member is a stale check.
    expect(Object.keys(MEMBERS).sort()).toEqual(declaredNames);
    for (const role of ROLES) {
      const owner = prepareOwner(role).owner;
      const keys = Reflect.ownKeys(owner).map(String).sort();
      expect({ role, extra: keys.filter((key) => !declaredNames.includes(key)) }).toEqual({ role, extra: [] });
      expect({ role, missing: declaredNames.filter((name) => !keys.includes(name)) }).toEqual({ role, missing: [] });
      expect({ role, frozen: Object.isFrozen(owner) }).toEqual({ role, frozen: true });
    }
  });

  it('rejects what it claims to reject, so the contract cannot go vacuous', () => {
    const live = { rows: [{ sid: 's-1' }] };
    expect(contractViolations(live)).not.toEqual([]);
    const shallow = Object.freeze({ rows: Object.freeze([Object.freeze({ sid: 's-1' })]) });
    expect(contractViolations(shallow)).toEqual([]);
    const nestedLive = Object.freeze({ rows: [{ sid: 's-1' }] });
    expect(contractViolations(nestedLive)).not.toEqual([]);
    // A frozen Map keeps its mutable internal state: freezing protects nothing.
    expect(contractViolations(Object.freeze(new Map()))).not.toEqual([]);
    expect(contractViolations(Object.freeze(new Set()))).not.toEqual([]);
    // A frozen array of closures is a capability list without an owner object.
    expect(contractViolations(Object.freeze([() => undefined]))).not.toEqual([]);
    // A frozen getter recomputes from live state: a view, not a copy.
    const accessor = Object.freeze(Object.defineProperty({}, 'live', { get: () => 1, enumerable: true }));
    expect(contractViolations(accessor)).not.toEqual([]);
    // The walk covers non-enumerable and symbol keys, not just `Object.keys`.
    const hidden = {};
    Object.defineProperty(hidden, 'hidden', { value: { sid: 's-1' }, enumerable: false, configurable: true });
    Object.freeze(hidden);
    expect(contractViolations(hidden).join(' ')).toContain('hidden');
    const symbolic = {};
    Object.defineProperty(symbolic, Symbol('slot'), { value: { sid: 's-1' }, enumerable: true, configurable: true });
    Object.freeze(symbolic);
    expect(contractViolations(symbolic).join(' ')).toContain('Symbol(slot)');
    // The mutation probe has teeth: on a live alias it moves the value it was
    // told to inspect, which is exactly what the next-read comparison watches.
    const internal = { rows: [{ sid: 's-1' }] };
    const nested = internal.rows[0];
    attemptMutation(internal);
    expect(nested.sid).not.toBe('s-1');
  });

  it('detects a nested alias shared with both comparison reads', () => {
    const liveRow = { sid: 'sess-1' };
    const leak = () => Object.freeze({ row: liveRow });
    const state = () => ({ catalogue: { row: liveRow } });
    expect(mutationViolations(leak(), state, leak)).toEqual([
      'mutating the handout moved sampled owner state',
      "the member's next read differs after mutating its handout",
    ]);
  });

  it('never hands out the live credit ledger (link.ts ledgerFor stays internal)', () => {
    const fixture = prepareOwner('node');
    const owner = fixture.owner;
    const ledger = owner.creditLedger(1, 'node-to-app');
    expect(ledger).not.toBeNull();
    expect(contractViolations(ledger)).toEqual([]);
    // The first read is already a copy: writing into it cannot reach the window.
    const stateBefore = fingerprint(ownerStateView(owner));
    const readBefore = fingerprint(ledger);
    attemptMutation(ledger);
    expect(fingerprint(ownerStateView(owner))).toBe(stateBefore);
    expect(fingerprint(owner.creditLedger(1, 'node-to-app'))).toBe(readBefore);
    // The live window still holds its own limits and accepts the caller's grant.
    expect(owner.applyCredit(fixture.creditCapability, fixture.grant)).toBe('allow');
    expect(owner.creditLedger(1, 'node-to-app')).toMatchObject({
      ch: 1,
      direction: 'node-to-app',
      creditRevision: fixture.grant.creditRevision,
      sendLimitSeq: fixture.grant.sendLimitSeq,
      sendLimitBytes: fixture.grant.sendLimitBytes,
    });
  });

  for (const role of ROLES) {
    it(`confines every declared member of the ${role} owner`, () => {
      const failures: string[] = [];
      for (const member of declared) {
        const contract = MEMBERS[member.name];
        if (contract === undefined) {
          failures.push(`${role}.${member.name}: no contract entry`);
          continue;
        }
        const fixture = prepareOwner(role, { attachReceiver: member.name !== 'attachCatalogue' });
        const owner = fixture.owner;
        const args = contract.args(fixture);
        if (!hasRequiredArguments(member, args)) {
          failures.push(`${role}.${member.name}: the contract supplies ${args.length} of ${member.required} required arguments`);
        }
        const invoke = (): unknown => invokeMember(owner, member.name, args);
        failures.push(...callViolations(invoke, owner, contract, capabilitySurface(member.name))
          .map((violation) => `${role}.${member.name}: ${violation}`));
      }
      expect(failures).toEqual([]);
    });

    it(`checks callable operations, credentials and terminal handles on the ${role} owner`, () => {
      for (const method of CAPABILITY_SURFACES.operations.methods) {
        const fixture = prepareOwner(role);
        const operations = fixture.owner.operations();
        const contract = MEMBERS[method];
        const args = contract.args(fixture);
        const invoke = () => invokeMember(operations, method, args);
        expect(callViolations(invoke, fixture.owner, contract, capabilitySurface(method)),
          `operations.${method}`).toEqual([]);
      }

      const fixture = prepareOwner(role);
      const { owner, lifecycleCapability, terminalCapability, resume } = fixture;
      for (const method of CAPABILITY_SURFACES.issueCapability.methods) {
        const args = method === 'isNodeAuthorized' ? ['node-1'] : [];
        const invoke = () => invokeMember(lifecycleCapability, method, args);
        expect(callViolations(invoke, owner, { expected: 'success', repeatable: true, refusalResult: false }),
          `issueCapability.${method}`).toEqual([]);
      }

      const handles = [fixture.handle];
      if (role === 'app') {
        const translated = owner.translateResume(terminalCapability, resume);
        if (!translated.ok) throw new Error(`expected a translated terminal handle: ${translated.code}`);
        handles.push(translated.handle);
      }
      for (const handle of handles) {
        for (const method of CAPABILITY_SURFACES.bindTerminal.methods) {
          expect(callViolations(() => handle[method](), owner,
            { expected: 'success', repeatable: true, refusalResult: false }), `handle.${method}`).toEqual([]);
        }
      }
    });
  }

  it('checks every catalogue capability method over a staged snapshot and documented refusals', () => {
    const { owner } = prepareOwner('app', { attachReceiver: false });
    const surface = owner.attachCatalogue({ nodeId: 'node-1' });
    const populated = (slice: TrunkCatalogueSlice | null): TrunkCatalogueSlice | null => {
      expect(slice?.rows).toMatchObject([{ sid: 'sess-1' }]);
      return slice;
    };
    const refusedLifecycleCall = (error: unknown): boolean =>
      error instanceof TypeError && /belongs to the trunk link/.test(error.message);
    const calls = {
      stage: () => {
        for (const record of catalogueRecords(owner)) {
          expect(callViolations(() => surface.stage(record), owner, { expected: 'success', repeatable: false }),
            `stage ${String(record.t)}`).toEqual([]);
        }
        const refuse = () => {
          const result = surface.stage({ t: 'ping' });
          expect(result).toMatchObject({ ok: false, code: 'catalogue-unknown-record' });
          return result;
        };
        expect(callViolations(refuse, owner, { expected: 'refusal', repeatable: false })).toEqual([]);
      },
      slice: () => expect(callViolations(() => populated(surface.slice('node-1')), owner,
        { expected: 'success', repeatable: true })).toEqual([]),
      sliceFor: () => expect(callViolations(() => populated(surface.sliceFor(owner.attachment(), 'node-1')), owner,
        { expected: 'success', repeatable: true })).toEqual([]),
      retire: () => expect(callViolations(() => surface.retire(), owner,
        { expected: 'refusal', repeatable: false, refusal: refusedLifecycleCall })).toEqual([]),
      reset: () => expect(callViolations(() => surface.reset(), owner,
        { expected: 'refusal', repeatable: false, refusal: refusedLifecycleCall })).toEqual([]),
    } satisfies Record<typeof CAPABILITY_SURFACES.attachCatalogue.methods[number], () => void>;
    for (const method of CAPABILITY_SURFACES.attachCatalogue.methods) calls[method]();
  });

  // Tripwire only — syntactic, not a confinement proof (see the header).
  it('tripwire: no trunk module declares module-scope mutable state', () => {
    const state = new Set(MODEL.ownerState);
    const mutable: string[] = [];
    const statics: string[] = [];
    const leaked: string[] = [];
    for (const { module, file } of moduleScope) {
      for (const statement of file.statements) {
        if (ts.isVariableStatement(statement)) {
          const constant = (statement.declarationList.flags & ts.NodeFlags.Const) !== 0;
          for (const declaration of statement.declarationList.declarations) {
            for (const name of bindingNames(declaration.name)) {
              if (!constant) mutable.push(`trunk/${module}#${name} [let/var]`);
              if (state.has(name)) leaked.push(`trunk/${module}#${name}`);
            }
          }
        } else if (ts.isClassDeclaration(statement)) {
          for (const member of statement.members) {
            // A static field or static block is module-scope state in disguise.
            if (ts.isClassStaticBlockDeclaration(member)) {
              statics.push(`trunk/${module}#${statement.name?.text ?? '?'} [static block]`);
            } else if (ts.isPropertyDeclaration(member)
              && member.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword) === true) {
              statics.push(`trunk/${module}#${statement.name?.text ?? '?'}.${member.name.getText(file)} [static field]`);
            }
          }
        }
      }
    }
    // The derivation must find state: an empty set would make this vacuous.
    expect(MODEL.ownerState.length).toBeGreaterThan(0);
    expect(mutable).toEqual([]);
    expect(statics).toEqual([]);
    // Generation state is a factory-scope binding only, never a module export.
    expect(leaked).toEqual([]);
  });

  // Tripwire only — syntactic, not a confinement proof (see the header).
  it('tripwire: no trunk module writes a module-scope binding or a shared root', () => {
    const writes = moduleScope.flatMap(({ module, file }) =>
      writesIn(file, module, moduleScopeNames(file)));
    expect(writes).toEqual([]);
  });
});
