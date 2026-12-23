/**
 * Transitive import-graph boundary guard (replaces package-level `hono` ban).
 *
 * Enforces:
 * - `./workstation/*`, `./trunk`, and client `./node-enrolment/wire` never
 *   transitively import `hono`, `pg`, `node:sqlite`, `@playwright/*`,
 *   `happy-dom`, `xterm`, or `@xterm/*`.
 * - Pure moved terminal/modal modules never import `node:child_process`,
 *   `node:fs`, `node:os`, `node:async_hooks`, or `node:http`.
 * - Classifies every guarded subpath explicitly as `browser-safe` vs `node-only`.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const BANNED_SERVER_OR_UI = [
  /^hono(?:\/|$)/,
  /^pg(?:\/|$)/,
  /^node:sqlite$/,
  /^@playwright\//,
  /^happy-dom(?:\/|$)/,
  /^xterm(?:\/|$)/,
  /^@xterm\//,
];
const BANNED_PURE_NODE_BUILTINS = [
  /^node:child_process$/,
  /^node:fs(?:\/promises)?$/,
  /^node:os$/,
  /^node:async_hooks$/,
  /^node:http$/,
];

const IMPORT_RE = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;

function collectTransitiveImports(entryRel: string): { files: string[]; externals: string[] } {
  const queue = [resolve(PKG_ROOT, entryRel)];
  const seen = new Set<string>();
  const externals = new Set<string>();

  while (queue.length > 0) {
    const file = queue.shift()!;
    if (seen.has(file) || !existsSync(file)) continue;
    seen.add(file);
    const source = readFileSync(file, 'utf8');
    let match: RegExpExecArray | null;
    IMPORT_RE.lastIndex = 0;
    while ((match = IMPORT_RE.exec(source)) !== null) {
      const spec = match[1] ?? match[2]!;
      if (spec.startsWith('./') || spec.startsWith('../')) {
        const candidate = resolve(dirname(file), spec.replace(/\.js$/, '.ts'));
        const indexCandidate = resolve(dirname(file), spec.replace(/\.js$/, ''), 'index.ts');
        if (existsSync(candidate)) queue.push(candidate);
        else if (existsSync(indexCandidate)) queue.push(indexCandidate);
      } else {
        externals.add(spec);
      }
    }
  }
  return { files: [...seen].sort(), externals: [...externals].sort() };
}

const SUBPATH_CLASSIFICATION = [
  { name: './workstation/consent', entry: 'src/workstation/consent/index.ts', runtime: 'browser-safe', pure: true },
  { name: './workstation/consent/tty', entry: 'src/workstation/consent/tty-posix.ts', runtime: 'node-only', pure: false },
  { name: './workstation/process-pilot', entry: 'src/workstation/process-pilot/index.ts', runtime: 'browser-safe', pure: true },
  { name: './workstation/terminal', entry: 'src/workstation/terminal/index.ts', runtime: 'browser-safe', pure: true },
  { name: './workstation/catalogue-privacy', entry: 'src/workstation/catalogue-privacy/index.ts', runtime: 'node-only', pure: true },
  { name: './workstation/profile', entry: 'src/workstation/profile/index.ts', runtime: 'node-only', pure: false },
  { name: './workstation/enrolment-client', entry: 'src/workstation/enrolment-client/index.ts', runtime: 'node-only', pure: false },
  { name: './workstation/link', entry: 'src/workstation/link/index.ts', runtime: 'node-only', pure: false },
  { name: './workstation/run-proof', entry: 'src/workstation/run-proof/index.ts', runtime: 'node-only', pure: false },
  { name: './workstation/runner', entry: 'src/workstation/runner/index.ts', runtime: 'browser-safe', pure: true },
  { name: './workstation/lane-pilot', entry: 'src/workstation/lane-pilot/index.ts', runtime: 'node-only', pure: false },
  { name: './trunk', entry: 'src/trunk/index.ts', runtime: 'node-only', pure: true },
  { name: './node-enrolment/wire', entry: 'src/node-enrolment/wire.ts', runtime: 'node-only', pure: true },
] as const;

describe('cluster-mesh subpath import-graph boundary', () => {
  for (const subpath of SUBPATH_CLASSIFICATION) {
    it(`${subpath.name} (${subpath.runtime}) avoids banned server/UI/sqlite deps`, () => {
      const { externals } = collectTransitiveImports(subpath.entry);
      for (const spec of externals) {
        for (const banned of BANNED_SERVER_OR_UI) {
          expect(spec, `${subpath.name} imported banned ${spec}`).not.toMatch(banned);
        }
        if (subpath.pure) {
          for (const banned of BANNED_PURE_NODE_BUILTINS) {
            expect(spec, `${subpath.name} imported disallowed Node built-in ${spec}`).not.toMatch(banned);
          }
        }
        if (subpath.runtime === 'browser-safe') {
          expect(spec.startsWith('node:'), `${subpath.name} must stay browser-safe (saw ${spec})`).toBe(false);
        }
      }
    });
  }
});
