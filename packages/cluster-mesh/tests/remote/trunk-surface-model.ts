// §8 source model: derives, from the compiled trunk module surface, the
// complete set of operations that can mutate generation-scoped state, and
// enumerates every production consumer of that surface in every supported
// module-reference form. Nothing here is a hand-written inventory: the only
// literals are the reviewed entry points and the package subpath that maps to
// them, so a new exported factory, a new member of a returned interface, a
// new mutating call site or a new consumer form all reach the caller as a
// derived member that the classification must already name.
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '../../src');
const PACKAGE = join(SRC, '..');

/** The reviewed modules a production consumer of the trunk may import (§8). */
export const ENTRY_POINTS = ['trunk/index.ts', 'trunk/link.ts', 'trunk/claude-change.ts'] as const;

/** The package subpath that publishes `trunk/index.ts` (`package.json#exports`). */
const PACKAGE_TRUNK_SPECIFIER = '@sentropic/cluster-mesh/trunk';
const PACKAGE_ROOT_SPECIFIER = '@sentropic/cluster-mesh';

const OPTIONS: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  strict: true,
  skipLibCheck: true,
  noEmit: true,
  types: [],
};

/** One module reference, in any supported form, with its resolved target. */
export interface ModuleReference {
  /** Referencing module, relative to `src/`. */
  readonly from: string;
  /** The specifier exactly as written. */
  readonly specifier: string;
  /** `static-import` | `static-export` | `import-equals` | `dynamic-import` | `require` | `import-type`. */
  readonly form: string;
  /** Names bound from the target: a name, `default`, `*`, or `<side-effect>`. */
  readonly names: readonly string[];
  /** Resolved module relative to `src/`, or null when it is not operational. */
  readonly target: string | null;
  /** True when the reference target is the trunk surface. */
  readonly operational: boolean;
}

/** A derived mutating (or mutating-by-contract) operational surface member. */
export interface DerivedMember {
  /** `<module>#<head>.<member>` or `<module>#<exported function>` for a bare factory. */
  readonly surface: string;
  readonly module: string;
  readonly factory: string | null;
  readonly head: string;
  readonly member: string | null;
  /**
   * `generation` when the owner constructs the surface, accepts it through a
   * `link` option, or calls the operation; `detached` when no owner edge or
   * owner-typed parameter exists and the member is therefore stateful without
   * being generation-scoped.
   */
  readonly scope: 'generation' | 'detached';
  /**
   * The owner-scope bindings this member's implementation writes, transitively
   * through the closure. Empty means the member cannot mutate state the owner
   * holds, whatever its own local writes are.
   */
  readonly ownerWrites: readonly string[];
  /** Static evidence for the derivation: direct writes, or the call that propagates. */
  readonly evidence: readonly string[];
}

export interface SurfaceModel {
  readonly consumers: readonly ModuleReference[];
  /** Operational references the compiler could not resolve: never ignored. */
  readonly unresolved: readonly ModuleReference[];
  readonly derived: readonly DerivedMember[];
  /** Every binding declared in the owner factory's scope: the generation state. */
  readonly ownerState: readonly string[];
}

const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true })
  .flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return walk(path);
    return entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts') ? [path] : [];
  });

const parseFile = (path: string): ts.SourceFile => ts.createSourceFile(
  path, readFileSync(path, 'utf8'), ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS,
);

/** Resolve a specifier to a module path relative to `src/`, or null. */
const resolveSpecifier = (from: string, specifier: string): string | null => {
  if (specifier === PACKAGE_TRUNK_SPECIFIER) return 'trunk/index.ts';
  if (specifier === PACKAGE_ROOT_SPECIFIER) return 'index.ts';
  if (!specifier.startsWith('.')) return null;
  const base = resolve(dirname(join(SRC, from)), specifier);
  for (const candidate of [base.replace(/\.js$/, '.ts'), `${base}.ts`, join(base, 'index.ts')]) {
    try {
      readFileSync(candidate);
      return relative(SRC, candidate);
    } catch {
      // try the next candidate
    }
  }
  return null;
};

const namesOf = (statement: ts.Node): string[] => {
  if (ts.isImportDeclaration(statement)) {
    const clause = statement.importClause;
    if (clause === undefined) return ['<side-effect>'];
    const names: string[] = [];
    if (clause.name !== undefined) names.push('default');
    if (clause.namedBindings !== undefined) {
      if (ts.isNamespaceImport(clause.namedBindings)) names.push('*');
      else names.push(...clause.namedBindings.elements.map((element) => element.propertyName?.text ?? element.name.text));
    }
    return names;
  }
  if (ts.isExportDeclaration(statement)) {
    if (statement.exportClause === undefined) return ['*'];
    if (ts.isNamespaceExport(statement.exportClause)) return ['*'];
    return statement.exportClause.elements.map((element) => element.propertyName?.text ?? element.name.text);
  }
  return ['*'];
};

/** Every module reference in one file, in every form the compiler supports. */
const referencesIn = (file: ts.SourceFile, from: string): ModuleReference[] => {
  const out: ModuleReference[] = [];
  const add = (node: ts.Node, specifier: string, form: string, names: readonly string[]): void => {
    const target = resolveSpecifier(from, specifier);
    const operational = target !== null && (target.startsWith('trunk/') || target === PACKAGE_TRUNK_SPECIFIER);
    out.push({ from, specifier, form, names, target, operational });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      add(node, node.moduleSpecifier.text, 'static-import', namesOf(node));
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined
      && ts.isStringLiteral(node.moduleSpecifier)) {
      add(node, node.moduleSpecifier.text, 'static-export', namesOf(node));
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)
      && node.moduleReference.expression !== undefined && ts.isStringLiteral(node.moduleReference.expression)) {
      add(node, node.moduleReference.expression.text, 'import-equals', [node.name.text]);
    } else if (ts.isCallExpression(node) && node.arguments.length === 1
      && ts.isStringLiteral(node.arguments[0] as ts.Expression)) {
      const literal = node.arguments[0] as ts.StringLiteral;
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) add(node, literal.text, 'dynamic-import', ['*']);
      else if (ts.isIdentifier(node.expression) && node.expression.text === 'require') {
        add(node, literal.text, 'require', ['*']);
      }
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)
      && ts.isStringLiteral(node.argument.literal)) {
      add(node, node.argument.literal.text, 'import-type', ['*']);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return out;
};

/** Every reference to the trunk from a production module outside `trunk/`. */
const consumersOf = (): { consumers: ModuleReference[]; unresolved: ModuleReference[] } => {
  const consumers: ModuleReference[] = [];
  const unresolved: ModuleReference[] = [];
  for (const path of walk(SRC)) {
    const from = relative(SRC, path);
    if (from.startsWith('trunk/')) continue;
    for (const reference of referencesIn(parseFile(path), from)) {
      // An operational-looking reference must resolve: a broken import of the
      // trunk is a hole in this inventory, never an absent consumer.
      const operationalLooking = reference.specifier.includes('trunk')
        || reference.specifier === PACKAGE_TRUNK_SPECIFIER;
      if (reference.target === null) {
        if (operationalLooking) unresolved.push(reference);
        continue;
      }
      if (reference.operational) consumers.push(reference);
    }
  }
  return { consumers, unresolved };
};

/** The operational dependency closure of the entry points, from their imports. */
const closureOf = (roots: readonly string[]): string[] => {
  const seen = new Set<string>();
  const pending = [...roots];
  while (pending.length > 0) {
    const next = pending.shift() as string;
    if (seen.has(next)) continue;
    seen.add(next);
    for (const reference of referencesIn(parseFile(join(SRC, next)), next)) {
      if (reference.target !== null) pending.push(reference.target);
    }
  }
  return [...seen].sort();
};

const MUTATING_METHODS = new Set([
  'set', 'add', 'delete', 'clear', 'push', 'pop', 'shift', 'unshift', 'splice',
  'sort', 'reverse', 'fill', 'copyWithin',
]);

const isFunctionLike = (node: ts.Node): boolean =>
  ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node)
  || ts.isMethodDeclaration(node);

const freshInitializer = (node: ts.Expression): boolean =>
  ts.isObjectLiteralExpression(node) || ts.isArrayLiteralExpression(node)
  || (ts.isNewExpression(node) && ts.isIdentifier(node.expression)
    && ['Map', 'Set', 'WeakMap', 'WeakSet'].includes(node.expression.text));

const isAssignment = (kind: ts.SyntaxKind): boolean =>
  kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment;

interface Fn {
  readonly node: ts.FunctionLikeDeclaration;
  readonly module: string;
  readonly name: string | null;
}

const nameOf = (node: ts.FunctionLikeDeclaration): string | null => {
  if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) {
    return node.name !== undefined && ts.isIdentifier(node.name) ? node.name.text : null;
  }
  const parent = node.parent;
  if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text;
  if (ts.isPropertyAssignment(parent) && ts.isIdentifier(parent.name)) return parent.name.text;
  if (ts.isPropertyAssignment(parent)) return parent.name.getText();
  return null;
};

/** Build the surface model once: consumers, unresolved references, derived mutators. */
export const buildSurfaceModel = (): SurfaceModel => {
  const { consumers, unresolved } = consumersOf();
  const roots = [...new Set([...ENTRY_POINTS, ...consumers.flatMap((reference) =>
    reference.target === null ? [] : [reference.target])])];
  const closure = closureOf(roots);
  const program = ts.createProgram(closure.map((module) => join(SRC, module)), OPTIONS);
  const checker = program.getTypeChecker();
  const moduleOf = (file: ts.SourceFile): string => relative(SRC, file.fileName);

  const allFns: Fn[] = [];
  for (const module of closure) {
    const file = program.getSourceFile(join(SRC, module)) as ts.SourceFile;
    const visit = (node: ts.Node): void => {
      if (isFunctionLike(node)) {
        const fn = node as ts.FunctionLikeDeclaration;
        allFns.push({ node: fn, module, name: nameOf(fn) });
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }

  /** Resolve an expression to the function it denotes, through locals and shorthands. */
  const resolveFn = (node: ts.Node): ts.FunctionLikeDeclaration | undefined => {
    if (ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node)) return node;
    if (ts.isVariableDeclaration(node)) {
      return node.initializer === undefined ? undefined : resolveFn(node.initializer);
    }
    if (ts.isPropertyAssignment(node)) return resolveFn(node.initializer);
    if (ts.isIdentifier(node)) {
      for (const declaration of checker.getSymbolAtLocation(node)?.declarations ?? []) {
        const fn = resolveFn(declaration);
        if (fn !== undefined) return fn;
      }
    }
    if (ts.isShorthandPropertyAssignment(node)) {
      for (const declaration of checker.getShorthandAssignmentValueSymbol(node)?.declarations ?? []) {
        const fn = resolveFn(declaration);
        if (fn !== undefined) return fn;
      }
    }
    return undefined;
  };

  /** Direct writes to state the function did not create locally. */
  const directWrites = (fn: ts.FunctionLikeDeclaration): string[] => {
    const body = fn.body;
    if (body === undefined) return [];
    const localAny = new Set<ts.Symbol>();
    const localFresh = new Set<ts.Symbol>();
    const collect = (node: ts.Node): void => {
      if (node !== body && isFunctionLike(node)) return;
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
        const symbol = checker.getSymbolAtLocation(node.name);
        if (symbol !== undefined) {
          localAny.add(symbol);
          if (node.initializer !== undefined && freshInitializer(node.initializer)) localFresh.add(symbol);
        }
      }
      ts.forEachChild(node, collect);
    };
    collect(body);
    const fresh = (expr: ts.Expression): boolean => {
      if (ts.isIdentifier(expr)) {
        const symbol = checker.getSymbolAtLocation(expr);
        return symbol !== undefined && localFresh.has(symbol);
      }
      if (ts.isParenthesizedExpression(expr)) return fresh(expr.expression);
      return freshInitializer(expr);
    };
    const target = (expr: ts.Expression): string | null => {
      if (ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr)) {
        return fresh(expr.expression) ? null : expr.getText();
      }
      if (ts.isIdentifier(expr)) {
        const symbol = checker.getSymbolAtLocation(expr);
        return symbol === undefined || !localAny.has(symbol) ? expr.text : null;
      }
      return expr.getText();
    };
    const found: string[] = [];
    const visit = (node: ts.Node): void => {
      if (node !== body && isFunctionLike(node)) return;
      if (ts.isBinaryExpression(node) && isAssignment(node.operatorToken.kind)) {
        const hit = target(node.left);
        if (hit !== null) found.push(`assign ${hit}`);
      }
      if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node))
        && (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)) {
        const hit = target(node.operand);
        if (hit !== null) found.push(`update ${hit}`);
      }
      if (ts.isDeleteExpression(node)) found.push(`delete ${node.getText()}`);
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const name = node.expression.name.text;
        const receiver = node.expression.expression;
        if (MUTATING_METHODS.has(name) && !fresh(receiver)) found.push(`call ${receiver.getText()}.${name}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(body);
    return found;
  };

  const direct = new Map<ts.FunctionLikeDeclaration, string[]>();
  const mutating = new Set<ts.FunctionLikeDeclaration>();
  for (const fn of allFns) {
    const writes = directWrites(fn.node);
    direct.set(fn.node, writes);
    if (writes.length > 0) mutating.add(fn.node);
  }

  const callsIn = (fn: ts.FunctionLikeDeclaration): ts.CallExpression[] => {
    const body = fn.body;
    if (body === undefined) return [];
    const out: ts.CallExpression[] = [];
    const visit = (node: ts.Node): void => {
      if (node !== body && isFunctionLike(node)) return;
      if (ts.isCallExpression(node)) out.push(node);
      ts.forEachChild(node, visit);
    };
    visit(body);
    return out;
  };

  const calleeFn = (call: ts.CallExpression): ts.FunctionLikeDeclaration | undefined => {
    const callee = call.expression;
    if (ts.isIdentifier(callee)) {
      const symbol = checker.getSymbolAtLocation(callee);
      if (symbol === undefined) return undefined;
      const resolved = (symbol.flags & ts.SymbolFlags.Alias) !== 0 ? checker.getAliasedSymbol(symbol) : symbol;
      for (const declaration of resolved.declarations ?? []) {
        const fn = resolveFn(declaration);
        if (fn !== undefined) return fn;
      }
    }
    return undefined;
  };

  const mutatingNames = (): Set<string> => {
    const names = new Set<string>();
    for (const fn of allFns) {
      if (mutating.has(fn.node) && fn.name !== null) names.add(fn.name);
    }
    return names;
  };

  /** Fixed point: a function that calls a mutating operation mutates too. */
  let changed = true;
  while (changed) {
    changed = false;
    const names = mutatingNames();
    for (const fn of allFns) {
      if (mutating.has(fn.node)) continue;
      for (const call of callsIn(fn.node)) {
        const callee = call.expression;
        const hit = ts.isIdentifier(callee)
          ? (() => {
            const target = calleeFn(call);
            return target !== undefined && mutating.has(target);
          })()
          : ts.isPropertyAccessExpression(callee) && names.has(callee.name.text);
        if (hit) {
          mutating.add(fn.node);
          changed = true;
          break;
        }
      }
    }
  }

  /** The object literal a factory returns, following locals and freeze/seal. */
  const productOf = (node: ts.Node, depth = 0): ts.ObjectLiteralExpression | undefined => {
    if (depth > 6) return undefined;
    if (ts.isObjectLiteralExpression(node)) return node;
    if (ts.isParenthesizedExpression(node)) return productOf(node.expression, depth + 1);
    if (ts.isCallExpression(node)) {
      const arg = node.arguments[0];
      const isFreeze = (ts.isIdentifier(node.expression) && ['freeze', 'seal'].includes(node.expression.text))
        || (ts.isPropertyAccessExpression(node.expression) && ['freeze', 'seal'].includes(node.expression.name.text));
      if (arg !== undefined && isFreeze) return productOf(arg, depth + 1);
      return undefined;
    }
    if (ts.isIdentifier(node)) {
      for (const declaration of checker.getSymbolAtLocation(node)?.declarations ?? []) {
        if (ts.isVariableDeclaration(declaration) && declaration.initializer !== undefined) {
          return productOf(declaration.initializer, depth + 1);
        }
      }
    }
    return undefined;
  };

  const exportedDeclarations = (file: ts.SourceFile): (ts.FunctionDeclaration | ts.VariableDeclaration)[] => {
    const out: (ts.FunctionDeclaration | ts.VariableDeclaration)[] = [];
    for (const statement of file.statements) {
      const exported = (ts.getModifiers(statement as ts.HasModifiers) ?? [])
        .some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
      if (!exported) continue;
      if (ts.isFunctionDeclaration(statement)) out.push(statement);
      if (ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) out.push(declaration);
      }
    }
    return out;
  };

  /** The direct return literals of one factory, never those of its nested closures. */
  const returnsOf = (fn: ts.FunctionLikeDeclaration): ts.ObjectLiteralExpression[] => {
    const body = fn.body;
    if (body === undefined) return [];
    const out: ts.ObjectLiteralExpression[] = [];
    const visit = (node: ts.Node): void => {
      if (node !== body && isFunctionLike(node)) return;
      if (ts.isReturnStatement(node) && node.expression !== undefined) {
        const product = productOf(node.expression);
        if (product !== undefined) out.push(product);
      }
      ts.forEachChild(node, visit);
    };
    visit(body);
    return out;
  };

  const memberImplementations = (
    product: ts.ObjectLiteralExpression,
  ): { name: string; implementation: ts.FunctionLikeDeclaration | undefined }[] =>
    product.properties.flatMap((property) => {
      const name = property.name?.getText() ?? null;
      if (name === null) return [];
      // Only an operation can mutate: a data property is not a surface entry.
      const operation = ts.isMethodDeclaration(property)
        || (ts.isShorthandPropertyAssignment(property)
          && resolveFn(property) !== undefined)
        || (ts.isPropertyAssignment(property)
          && (ts.isArrowFunction(property.initializer) || ts.isFunctionExpression(property.initializer)
            || (ts.isIdentifier(property.initializer) && resolveFn(property.initializer) !== undefined)));
      if (!operation) return [];
      const implementation = ts.isShorthandPropertyAssignment(property)
        ? resolveFn(property)
        : ts.isMethodDeclaration(property)
          ? property
          : ts.isPropertyAssignment(property) ? resolveFn(property.initializer) : undefined;
      return [{ name, implementation }];
    });

  /**
   * The members of one factory's product, following the two delegation forms a
   * factory uses: returning another factory's product, and returning a
   * destructured subset of it. A resolved member is attributed to the outer
   * factory's declared surface; an unresolved one is kept (fail closed) so it
   * must be classified rather than silently disappear.
   */
  const factoryMembers = (
    fn: ts.FunctionLikeDeclaration,
    depth = 0,
    seen = new Set<ts.FunctionLikeDeclaration>(),
  ): Map<string, ts.FunctionLikeDeclaration | undefined> => {
    const out = new Map<string, ts.FunctionLikeDeclaration | undefined>();
    if (depth > 4 || seen.has(fn) || fn.body === undefined) return out;
    seen.add(fn);
    for (const product of returnsOf(fn)) {
      for (const { name, implementation } of memberImplementations(product)) {
        if (!out.has(name)) out.set(name, implementation);
      }
    }
    const delegate = (call: ts.CallExpression | undefined): Map<string, ts.FunctionLikeDeclaration | undefined> | undefined => {
      if (call === undefined || !ts.isIdentifier(call.expression)) return undefined;
      const target = calleeFn(call);
      if (target === undefined || !allFns.some((entry) => entry.node === target)) return undefined;
      return factoryMembers(target, depth + 1, seen);
    };
    const visit = (node: ts.Node): void => {
      if (node !== fn.body && isFunctionLike(node)) return;
      if (ts.isReturnStatement(node) && node.expression !== undefined
        && ts.isCallExpression(node.expression)) {
        for (const [name, implementation] of delegate(node.expression) ?? []) {
          if (!out.has(name)) out.set(name, implementation);
        }
      }
      if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name)
        && node.initializer !== undefined && ts.isCallExpression(node.initializer)) {
        const delegated = delegate(node.initializer);
        if (delegated !== undefined) {
          for (const element of node.name.elements) {
            if (!ts.isIdentifier(element.name)) continue;
            if (delegated.has(element.name.text)) out.set(element.name.text, delegated.get(element.name.text));
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(fn.body);
    return out;
  };

  /** Base names of the bindings a function writes, from the derivation evidence. */
  const writtenNames = (fn: ts.FunctionLikeDeclaration): Set<string> => {
    const names = new Set<string>();
    for (const line of direct.get(fn) ?? []) {
      const target = line.replace(/^(assign|update|delete|call) /, '');
      const base = target.split(/[.[(]/)[0];
      if (base !== undefined && base.length > 0) names.add(base);
    }
    return names;
  };

  /** Transitive writes through identifier calls inside the closure. */
  const transitiveWrites = (fn: ts.FunctionLikeDeclaration): Set<string> => {
    const out = new Set<string>();
    const visited = new Set<ts.FunctionLikeDeclaration>();
    const walk = (node: ts.FunctionLikeDeclaration, depth: number): void => {
      if (depth > 16 || visited.has(node)) return;
      visited.add(node);
      for (const name of writtenNames(node)) out.add(name);
      for (const call of callsIn(node)) {
        const target = calleeFn(call);
        if (target !== undefined) walk(target, depth + 1);
      }
    };
    walk(fn, 0);
    return out;
  };

  /** Declarations of the owner factory's own scope: the generation-scoped state. */
  const ownerLocals = (): Set<string> => {
    const names = new Set<string>();
    for (const entry of allFns) {
      if (entry.name !== 'createTrunkLinkOwner') continue;
      const body = entry.node.body;
      if (body === undefined) continue;
      const visit = (node: ts.Node): void => {
        if (node !== body && isFunctionLike(node)) return;
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) names.add(node.name.text);
        ts.forEachChild(node, visit);
      };
      visit(body);
    }
    return names;
  };
  const ownerState = ownerLocals();
  const ownerWritesOf = (fn: ts.FunctionLikeDeclaration): string[] =>
    [...transitiveWrites(fn)].filter((name) => ownerState.has(name)).sort();

  const derived = new Map<string, DerivedMember>();
  const addMember = (
    module: string,
    head: string,
    factory: string,
    member: string,
    scope: 'generation' | 'detached',
    ownerWrites: readonly string[],
    evidence: readonly string[],
  ): void => {
    const surface = `${module}#${head}.${member}`;
    if (!derived.has(surface)) {
      derived.set(surface, { surface, module, factory, head, member, scope, ownerWrites, evidence });
    }
  };

  /**
   * §8 reachability: the owner factory, every function it calls inside the
   * closure, and every factory that takes the owner through a `link` option.
   * A surface outside this set has no edge to the owner, so its mutations are
   * stateful but not generation-scoped — and the guard below pins that absence
   * so a new edge moves it into the attested set instead of slipping by.
   */
  const ownerReachable = new Set<ts.FunctionLikeDeclaration>();
  const ownerEdges = (fn: ts.FunctionLikeDeclaration, depth = 0): void => {
    if (depth > 16 || ownerReachable.has(fn)) return;
    ownerReachable.add(fn);
    const body = fn.body;
    if (body === undefined) return;
    // Reachability follows the owner's own closures too: the operations it
    // returns are part of the owner, so the surfaces they call are owner-held.
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const target = calleeFn(node);
        if (target !== undefined) ownerEdges(target, depth + 1);
      }
      ts.forEachChild(node, visit);
    };
    visit(body);
  };
  for (const entry of allFns) {
    if (entry.name === 'createTrunkLinkOwner') ownerEdges(entry.node);
  }
  /** True when a parameter's type carries the owner, directly or in its options. */
  const takesOwner = (fn: ts.FunctionLikeDeclaration): boolean => {
    if ((fn.parameters ?? []).some((parameter) => parameter.type?.getText().includes('TrunkLinkOwner') === true)) {
      return true;
    }
    return (fn.parameters ?? []).some((parameter) => {
      const type = checker.getTypeAtLocation(parameter);
      return type.getProperties().some((property) => {
        const declarations = property.declarations ?? [];
        return declarations.some((declaration) => ts.isPropertySignature(declaration)
          && declaration.type?.getText().includes('TrunkLinkOwner') === true);
      });
    });
  };

  for (const module of closure.filter((path) => path.startsWith('trunk/'))) {
    const file = program.getSourceFile(join(SRC, module)) as ts.SourceFile;
    for (const declaration of exportedDeclarations(file)) {
      const fn = ts.isFunctionDeclaration(declaration) ? declaration : resolveFn(declaration);
      if (fn === undefined) continue;
      const factory = ts.isFunctionDeclaration(fn) && fn.name !== undefined
        ? fn.name.text
        : ts.isVariableDeclaration(declaration) && ts.isIdentifier(declaration.name)
          ? declaration.name.text
          : null;
      if (factory === null) continue;
      const head = ts.isFunctionDeclaration(fn) && fn.type !== undefined && ts.isTypeReferenceNode(fn.type)
        ? fn.type.typeName.getText(file)
        : factory;
      const scope: 'generation' | 'detached' = ownerReachable.has(fn) || takesOwner(fn)
        ? 'generation'
        : 'detached';
      let anyMember = false;
      for (const [name, implementation] of factoryMembers(fn)) {
        if (implementation === undefined) {
          // Fail closed: an unresolved operation is a mutator until classified.
          addMember(module, head, factory, name, scope, [], ['unresolved implementation']);
          anyMember = true;
          continue;
        }
        if (mutating.has(implementation)) {
          addMember(module, head, factory, name, scope, ownerWritesOf(implementation),
            direct.get(implementation)?.length
              ? (direct.get(implementation) as string[])
              : ['calls a mutating operation']);
          anyMember = true;
        }
      }
      if (anyMember) {
        const surface = `${module}#${factory}`;
        if (!derived.has(surface)) {
          derived.set(surface, {
            surface, module, factory, head, member: null, scope, ownerWrites: ownerWritesOf(fn),
            evidence: [`constructs a stateful ${head} surface`],
          });
        }
      } else if (mutating.has(fn)) {
        const surface = `${module}#${factory}`;
        derived.set(surface, {
          surface, module, factory, head, member: null, scope, ownerWrites: ownerWritesOf(fn),
          evidence: direct.get(fn)?.length ? (direct.get(fn) as string[]) : ['calls a mutating operation'],
        });
      }
    }
  }

  return {
    consumers,
    unresolved,
    ownerState: [...ownerState].sort(),
    derived: [...derived.values()].sort((left, right) => left.surface.localeCompare(right.surface)),
  };
};
