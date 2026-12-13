// §8 merge criterion — generation-scoped mutation is reachable ONLY through the
// link owner, proven BY CONSTRUCTION instead of by enumerating a runtime mutant
// per operation. Three checks close the chain, and a shape that would open it
// fails one of them:
//
//   1. Generation state is declared in exactly one scope: the owner factory's
//      own (`MODEL.ownerState`, derived from the compiled source). No
//      operational trunk module carries module-scope mutable state — no
//      `let`/`var`, no class static member, and no module-scope binding is ever
//      written by its own module (assignment, `delete`, `++/--`, a mutator
//      method, `Object.assign`/`Reflect.set`, or a `globalThis` write). A
//      module surface therefore cannot carry a handle to generation state: the
//      mutators are closures no import can name, so an exported mutator over
//      generation state cannot exist.
//   2. The only value that constructs generation state is the exported
//      `createTrunkLinkOwner`, and the owner it returns is frozen.
//   3. The owner hands out no mutable alias: for every member of the DECLARED
//      `TrunkLinkOwner` interface that a caller can invoke without supplying a
//      parameter, the generation state the owner reports must be unchanged, and
//      every object it returns must be either deeply frozen or a fresh copy
//      whose mutation cannot move the next read. The interface is read from the
//      source, so a member added later is covered without editing a table, and
//      the runtime keys must equal it exactly, so a hidden extra entry point
//      fails here.
//
// Consequence: an operational surface reaches generation state only by calling
// an owner method with an owner-issued capability — the §8 property itself. The
// export table stays pinned by trunk-operational-inventory.spec.ts and the
// per-member probes of trunk-ownership-closure.spec.ts stay as the fail-closed
// tripwire and the regression cover for each command's refusal path; neither is
// the evidence for §8 any more.
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import ts from 'typescript';
import type { TrunkLinkOwner } from '../../src/trunk/index.js';
import { buildSurfaceModel } from './trunk-surface-model.js';
import { activateTrunkApp, activateTrunkLink, createTrunkTestLink, TRUNK_TEST_ATTACHMENT } from './link-testkit.js';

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

/**
 * The declared members of `TrunkLinkOwner`, with the parameters a caller must
 * supply: a member requiring none is callable by any surface without a
 * credential, so it must not mutate generation state. A member shape this test
 * cannot classify — a data property, an index or call signature — fails closed:
 * it would be a state handout outside the method surface.
 */
const declaredOwnerMembers = (): { name: string; required: number }[] => {
  const file = parse(join(TRUNK, 'link.ts'));
  for (const statement of file.statements) {
    if (!ts.isInterfaceDeclaration(statement) || statement.name.text !== 'TrunkLinkOwner') continue;
    return statement.members.map((member) => {
      if (ts.isMethodSignature(member)) {
        const required = member.parameters.filter((parameter) =>
          parameter.questionToken === undefined && parameter.initializer === undefined).length;
        return { name: member.name.getText(file), required };
      }
      throw new Error(`unclassified TrunkLinkOwner member: ${member.getText(file)}`);
    });
  }
  throw new Error('TrunkLinkOwner interface not found in trunk/link.ts');
};

const activeOwner = (role: 'node' | 'app'): TrunkLinkOwner => {
  const link = createTrunkTestLink({
    attachment: TRUNK_TEST_ATTACHMENT,
    authorizedNodes: ['node-1', 'node-2'],
    role,
    now: () => 2_000_000,
    deadlineMs: 15_000,
  });
  if (role === 'node') activateTrunkLink(link);
  else activateTrunkApp(link);
  expect(link.phase()).toBe('ACTIVE');
  return link;
};

/** Everything the owner reports about its generation state, as one comparable string. */
const fingerprint = (owner: TrunkLinkOwner): string => JSON.stringify({
  snapshot: owner.snapshot(),
  admitted: owner.admittedOutbound(),
  bindings: [0, 1, 2, 3].map((ch) => owner.binding(ch)),
  bindingsBySid: ['sess-1', 'sess-2'].map((sid) => owner.bindingForSid(sid)),
  credit: [0, 1, 2, 3].flatMap((ch) => [
    owner.creditLedger(ch, 'node-to-app'), owner.creditLedger(ch, 'app-to-node'),
  ]),
  slices: ['node-1', 'node-2'].map((nodeId) => owner.catalogueSlice(nodeId)),
  termination: owner.termination(),
  watching: owner.watching(),
  instanceNonce: owner.instanceNonce(),
  propagationFence: owner.propagationFence(),
});

const deepFrozen = (value: unknown): boolean => {
  if (typeof value !== 'object' || value === null) return true;
  if (!Object.isFrozen(value)) return false;
  return Object.values(value).every(deepFrozen);
};

/** Mutate every reachable slot; a frozen graph refuses on its own. */
const attemptMutation = (value: unknown, seen = new Set<unknown>()): void => {
  if (typeof value !== 'object' || value === null || seen.has(value)) return;
  seen.add(value);
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    try {
      record[key] = `mutated:${key}`;
    } catch {
      // The frozen graph refused the write: that is the expected outcome.
    }
    attemptMutation(record[key], seen);
  }
  if (Array.isArray(value)) {
    try {
      value.push('mutated');
    } catch {
      // Frozen array: the intended refusal.
    }
  }
};

const moduleScope = trunkModules().map((module) => ({ module, file: parse(join(TRUNK, module)) }));

describe('RM-C §8 capability confinement (by construction)', () => {
  it('declares generation state in the owner factory and nowhere at module scope', () => {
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

  it('never writes a module-scope binding or a shared process root from any trunk module', () => {
    const writes = moduleScope.flatMap(({ module, file }) =>
      writesIn(file, module, moduleScopeNames(file)));
    expect(writes).toEqual([]);
  });

  it('binds the owner to its declared interface and hands out no mutable alias', () => {
    const declared = declaredOwnerMembers();
    const declaredNames = declared.map((member) => member.name).sort();
    expect(declaredNames.length).toBeGreaterThan(0);
    const failures: string[] = [];
    for (const role of ['node', 'app'] as const) {
      const owner = activeOwner(role);
      const keys = Reflect.ownKeys(owner).map(String).sort();
      // Fail closed: a hidden or missing entry point is not this interface.
      const extra = keys.filter((key) => !declaredNames.includes(key));
      const missing = declaredNames.filter((name) => !keys.includes(name));
      if (extra.length > 0 || missing.length > 0) {
        failures.push(`${role}: owner is not the declared interface (extra ${extra.join(',') || '-'}; missing ${missing.join(',') || '-'})`);
        continue;
      }
      if (!Object.isFrozen(owner)) failures.push(`${role}: the owner object is not frozen`);
      for (const member of declared) {
        if (member.required !== 0) continue;
        const read = (owner as unknown as Record<string, unknown>)[member.name];
        if (typeof read !== 'function') {
          failures.push(`${role}.${member.name}: declared as a method but is not callable`);
          continue;
        }
        const before = fingerprint(owner);
        let handout: unknown;
        try {
          handout = read.call(owner);
        } catch (error) {
          failures.push(`${role}.${member.name}: threw ${String(error)}`);
          continue;
        }
        if (fingerprint(owner) !== before) {
          failures.push(`${role}.${member.name}: a credential-free entry moved generation state`);
          continue;
        }
        if (typeof handout !== 'object' || handout === null) continue;
        const again = read.call(owner);
        if (handout === again) {
          // A shared handout is the state itself: it must be immutable.
          if (!deepFrozen(handout)) failures.push(`${role}.${member.name}: a shared handout is not deeply frozen`);
          continue;
        }
        attemptMutation(handout);
        if (fingerprint(owner) !== before) {
          failures.push(`${role}.${member.name}: mutating a detached handout moved generation state`);
          continue;
        }
        if (JSON.stringify(again) !== JSON.stringify(read.call(owner))) {
          failures.push(`${role}.${member.name}: two reads of a detached handout disagree`);
        }
      }
    }
    expect(failures).toEqual([]);
  });
});
