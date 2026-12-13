// Real offline guards for Lot 1 (RED 1.1): a runtime deny on every Node
// egress primitive a storage client would use, and a static walk of the
// module graph reachable from session-archive.
import { readFileSync, readdirSync } from 'node:fs';
import dgram from 'node:dgram';
import dns from 'node:dns';
import http from 'node:http';
import http2 from 'node:http2';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import tls from 'node:tls';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createSourceFile, forEachChild, isCallExpression, isExportDeclaration, isIdentifier, isImportDeclaration,
  isImportEqualsDeclaration, isExternalModuleReference, isStringLiteralLike, ScriptKind, ScriptTarget, SyntaxKind,
  type Node,
} from 'typescript';

export interface NetworkDeny {
  /** Every attempted egress, in order. Must stay empty. */
  readonly attempts: string[];
  restore(): void;
}

type AnyTarget = Record<string, unknown>;

const replaceable = (target: unknown): AnyTarget => target as AnyTarget;

/** Deny every egress primitive; any attempt throws and is recorded. */
export const installNetworkDeny = (): NetworkDeny => {
  const attempts: string[] = [];
  const undo: Array<() => void> = [];
  const patch = (target: unknown, key: string, via: string): void => {
    const holder = replaceable(target);
    const original = holder[key];
    holder[key] = (..._args: unknown[]) => {
      attempts.push(via);
      throw new Error(`network access is forbidden in Lot 1: ${via}`);
    };
    undo.push(() => { holder[key] = original; });
  };
  patch(net.Socket.prototype, 'connect', 'net.Socket.connect');
  patch(net, 'connect', 'net.connect');
  patch(net, 'createConnection', 'net.createConnection');
  patch(tls, 'connect', 'tls.connect');
  patch(dns, 'lookup', 'dns.lookup');
  patch(dns, 'resolve', 'dns.resolve');
  patch(replaceable(dns).promises, 'lookup', 'dns.promises.lookup');
  patch(http, 'request', 'http.request');
  patch(http, 'get', 'http.get');
  patch(https, 'request', 'https.request');
  patch(https, 'get', 'https.get');
  patch(http2, 'connect', 'http2.connect');
  patch(dgram, 'createSocket', 'dgram.createSocket');
  patch(globalThis, 'fetch', 'fetch');
  // Patching the CommonJS module objects leaves the built-in ESM namespace
  // exports pointing at the originals, so `import { request } from 'node:https'`
  // captured before this call would still reach the network (MAJOR 4).
  syncBuiltinESMExports();
  return {
    attempts,
    restore: () => {
      for (const step of undo.reverse()) step();
      // Re-sync so the ESM bindings follow the restored functions too.
      syncBuiltinESMExports();
    },
  };
};

/**
 * Install the deny, then run `body`. Evaluating the module graph inside the
 * guarded window covers import-time egress (MAJOR 4); bindings captured before
 * the window are handled by the built-in ESM re-sync in `installNetworkDeny`.
 */
export const withNetworkDeny = async <T>(body: () => Promise<T>): Promise<{ readonly result: T; readonly attempts: readonly string[] }> => {
  const deny = installNetworkDeny();
  try {
    return { result: await body(), attempts: deny.attempts };
  } finally {
    deny.restore();
  }
};

const NETWORK_SPECIFIERS: readonly RegExp[] = [
  /^node:net$/, /^node:tls$/, /^node:http$/, /^node:https$/, /^node:http2$/,
  /^node:dgram$/, /^node:dns(\/promises)?$/, /^net$/, /^tls$/, /^http$/, /^https$/,
  /^undici$/, /^node-fetch$/, /^got$/, /^axios$/, /^aws-sdk$/, /^@aws-sdk\//,
  /^@sentropic\/llm-(mesh|gateway)$/,
];

/**
 * Module edges of one file, read from its syntax tree rather than its text: a
 * comment or a string literal that happens to spell `import(name)` is not an
 * edge, and a run-time `import(name)` is (MAJOR 4).
 */
interface ModuleEdges {
  readonly specifiers: readonly string[];
  readonly nonLiteral: boolean;
}

const edgesOf = (file: string): ModuleEdges => {
  const source = createSourceFile(file, readFileSync(file, 'utf8'), ScriptTarget.Latest, true, ScriptKind.TS);
  const specifiers: string[] = [];
  let nonLiteral = false;
  const recordSpecifier = (node: Node | undefined): void => {
    if (node === undefined) return;
    if (isStringLiteralLike(node)) specifiers.push(node.text);
    else nonLiteral = true;
  };
  const visit = (node: Node): void => {
    if (isImportDeclaration(node) || isExportDeclaration(node)) recordSpecifier(node.moduleSpecifier);
    if (isImportEqualsDeclaration(node) && isExternalModuleReference(node.moduleReference)) {
      recordSpecifier(node.moduleReference.expression);
    }
    if (isCallExpression(node)) {
      const callee = node.expression;
      const dynamicImport = callee.kind === SyntaxKind.ImportKeyword;
      const requireCall = isIdentifier(callee) && callee.text === 'require';
      if ((dynamicImport || requireCall) && node.arguments.length > 0) recordSpecifier(node.arguments[0]);
    }
    forEachChild(node, visit);
  };
  forEachChild(source, visit);
  return { specifiers, nonLiteral };
};

const sessionArchiveRoot = (): string => fileURLToPath(new URL('../../src/session-archive/', import.meta.url));

const walkSources = (dir: string): string[] => readdirSync(dir, { withFileTypes: true })
  .flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return walkSources(path);
    return entry.isFile() && entry.name.endsWith('.ts') ? [path] : [];
  })
  .sort();

/** Every source file of the package, nested directories included. */
export const sessionArchiveSourceFiles = (): string[] => walkSources(sessionArchiveRoot());

/** Every specifier and bare package one entry point can reach, grown from the
 * entry file through every directory level it imports from. */
export interface ModuleGraph {
  readonly files: string[];
  readonly bare: string[];
  /** Files holding a run-time import whose specifier is not a literal. */
  readonly nonLiteral: string[];
}

export const moduleGraphFrom = (entry: string): ModuleGraph => {
  const pending = [entry];
  const seen = new Set<string>();
  const bare = new Set<string>();
  const nonLiteral: string[] = [];
  while (pending.length > 0) {
    const file = pending.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const edges = edgesOf(file);
    if (edges.nonLiteral) nonLiteral.push(file);
    for (const specifier of edges.specifiers) {
      if (!specifier.startsWith('.')) { bare.add(specifier); continue; }
      pending.push(resolve(dirname(file), specifier.replace(/\.js$/u, '.ts')));
    }
  }
  return { files: [...seen].sort(), bare: [...bare].sort(), nonLiteral: nonLiteral.sort() };
};

const mergeGraphs = (graphs: readonly ModuleGraph[]): ModuleGraph => ({
  files: [...new Set(graphs.flatMap((graph) => graph.files))].sort(),
  bare: [...new Set(graphs.flatMap((graph) => graph.bare))].sort(),
  nonLiteral: [...new Set(graphs.flatMap((graph) => graph.nonLiteral))].sort(),
});

/** Every specifier and bare package the session-archive entries can reach. */
export const sessionArchiveGraph = (): ModuleGraph => {
  const root = sessionArchiveRoot();
  return mergeGraphs([join(root, 'index.ts'), join(root, 'bin.ts')].map((entry) => moduleGraphFrom(entry)));
};

export const sessionArchiveSources = (): string =>
  sessionArchiveSourceFiles().map((file) => readFileSync(file, 'utf8')).join('\n');

export const networkSpecifiersIn = (bare: readonly string[]): string[] =>
  bare.filter((specifier) => NETWORK_SPECIFIERS.some((pattern) => pattern.test(specifier)));

/**
 * Phase A may reach these built-ins and nothing else. A bare specifier outside
 * this list is a failure rather than an unscanned edge: the walk cannot audit
 * a package's own imports, so no package is admissible at all (MAJOR 4).
 */
export const ALLOWED_BARE_SPECIFIERS: readonly string[] = [
  'node:crypto', 'node:fs', 'node:fs/promises', 'node:os', 'node:path', 'node:sqlite',
];

/** Bare specifiers outside the audited set. Must stay empty. */
export const unauditedBareSpecifiers = (bare: readonly string[]): string[] =>
  bare.filter((specifier) => !ALLOWED_BARE_SPECIFIERS.includes(specifier));

/**
 * Files among `files` that import a specifier only known at run time. Such an
 * edge cannot be resolved statically, so it must not exist at all (MAJOR 4).
 */
export const nonLiteralImportsIn = (files: readonly string[]): string[] =>
  files.filter((file) => edgesOf(file).nonLiteral).sort();

/**
 * The scan is driven by the whole source tree, not by one directory listing: a
 * file in a nested directory is still part of the module graph the offline
 * guarantee must cover (MAJOR 4).
 */
export const nonLiteralImports = (): string[] => nonLiteralImportsIn(sessionArchiveSourceFiles());
