// Real offline guards for Lot 1 (RED 1.1): a runtime deny on every Node
// egress primitive a storage client would use, and a static walk of the
// module graph reachable from session-archive.
import { readFileSync, readdirSync } from 'node:fs';
import dgram from 'node:dgram';
import dns from 'node:dns';
import http from 'node:http';
import http2 from 'node:http2';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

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
  return { attempts, restore: () => { for (const step of undo.reverse()) step(); } };
};

/**
 * Install the deny, then run `body`. Evaluating the module graph inside the
 * guarded window covers import-time egress and snapshots built-in ESM
 * bindings through the patched functions, which installing the deny after the
 * static imports cannot do (MAJOR 4).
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

const SPECIFIER = /(?:from\s*|import\s*\(\s*|require\s*\(\s*|import\s+)['"]([^'"]+)['"]/gu;

const importsOf = (file: string): string[] => [...readFileSync(file, 'utf8').matchAll(SPECIFIER)].map((match) => match[1]!);

/** Every specifier and bare package the session-archive entry can reach. */
export const sessionArchiveGraph = (): { readonly files: string[]; readonly bare: string[] } => {
  const root = fileURLToPath(new URL('../../src/session-archive/', import.meta.url));
  const queue = [join(root, 'index.ts'), join(root, 'bin.ts')];
  const seen = new Set<string>();
  const bare = new Set<string>();
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const specifier of importsOf(file)) {
      if (!specifier.startsWith('.')) { bare.add(specifier); continue; }
      const target = resolve(dirname(file), specifier.replace(/\.js$/u, '.ts'));
      queue.push(target);
    }
  }
  return { files: [...seen].sort(), bare: [...bare].sort() };
};

export const sessionArchiveSources = (): string => {
  const root = fileURLToPath(new URL('../../src/session-archive/', import.meta.url));
  return readdirSync(root).filter((file) => file.endsWith('.ts'))
    .map((file) => readFileSync(join(root, file), 'utf8')).join('\n');
};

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

const NON_LITERAL_IMPORT = /(?:\bimport\s*\(|\brequire\s*\()\s*(?!["'])/u;

/**
 * Files that import a specifier only known at run time. Such an edge cannot be
 * resolved statically, so it must not exist at all (MAJOR 4).
 */
export const nonLiteralImports = (): string[] => {
  const root = fileURLToPath(new URL('../../src/session-archive/', import.meta.url));
  return readdirSync(root).filter((file) => file.endsWith('.ts'))
    .filter((file) => NON_LITERAL_IMPORT.test(readFileSync(join(root, file), 'utf8')))
    .sort();
};
