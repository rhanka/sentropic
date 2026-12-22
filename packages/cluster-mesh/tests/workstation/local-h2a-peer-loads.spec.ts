/**
 * F2 (P13): no module in the ported tree may load `@sentropic/h2a-runtime`
 * or `@sentropic/track` by name — every such edge goes through an
 * `inject-ports.ts` seam, so resolution happens in the host's module
 * scope (a strict-isolation install cannot see the peers from here).
 *
 * This guard scans the subtree sources for load primitives carrying a
 * peer specifier. Allowlists, each with its reason:
 * - `inject-ports.ts` itself: it NAMES the peers in seam metadata and
 *   diagnostics; the loads live in the host registrations it receives.
 * - `registry/bridge-lock.ts`: published entry-digest tables (data).
 * - Seam calls `resolvePeerPackage("...")` / `tryResolvePeerPackage("...")`:
 *   the specifier is an argument handed to the host resolver, not a load.
 * - `registry/cli-registry.ts` `createRequire(fromUrl).resolve(...)`: the
 *   packed-layout test seam resolving from a caller-supplied base only.
 * - `runtime/human-output-loader.ts` `HUMAN_OUTPUT_PACKAGE`: a specifier
 *   handed to a caller-supplied `importFn`; the default path uses the seam.
 * - `runtime/focus/serve.ts` `FOCUS_RUNTIME_DEPENDENCIES`: a manifest
 *   validation data list; resolution goes through `resolvePeerPackage`.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  registerHumanOutputLoader,
  registerPeerPackageResolver,
  resetInjectionsForTesting,
} from '../../src/workstation/local/h2a/inject-ports.js';
import { loadHumanOutputCatalog } from '../../src/workstation/local/h2a/runtime/human-output-loader.js';
import { resolveTrackManifestAsset } from '../../src/workstation/local/h2a/registry/cli-registry.js';

const here = dirname(fileURLToPath(import.meta.url));
const h2aRoot = join(here, '..', '..', 'src/workstation/local/h2a');

const PEER = '@sentropic/(?:h2a-runtime|track)';
const LOAD_PATTERNS: { name: string; re: RegExp }[] = [
  { name: 'static import/export-from', re: new RegExp(`\\bfrom\\s*["']${PEER}(?:/[^"']*)?["']`) },
  { name: 'side-effect import', re: new RegExp(`\\bimport\\s*["']${PEER}(?:/[^"']*)?["']`) },
  { name: 'dynamic import', re: new RegExp(`\\bimport\\s*\\(\\s*["']${PEER}(?:/[^"']*)?["']`) },
  { name: 'require', re: new RegExp(`\\brequire\\s*\\(\\s*["']${PEER}(?:/[^"']*)?["']`) },
  { name: 'resolve', re: new RegExp(`\\.resolve\\s*\\(\\s*["']${PEER}(?:/[^"']*)?["']`) },
  {
    name: 'variable specifier assigned for a later dynamic load',
    re: new RegExp(`\\b(?:const|let|var)\\s+[A-Za-z_$][A-Za-z0-9_$]*(?::\\s*string)?\\s*=\\s*["']${PEER}(?:/[^"']*)?["']`),
  },
];

const FILE_ALLOWLIST = new Set(['inject-ports.ts', 'registry/bridge-lock.ts']);
// Exact line shapes that stay legal: hand-off of a specifier to a seam or
// to a caller-supplied base/import, and the two data constants above.
const LINE_ALLOWLIST: { file: string; re: RegExp }[] = [
  { file: '*', re: /\b(?:tryR|r)esolvePeerPackage\s*\(\s*["']@sentropic\// },
  { file: 'registry/cli-registry.ts', re: /createRequire\(fromUrl\)\.resolve\(/ },
  { file: 'runtime/human-output-loader.ts', re: /const HUMAN_OUTPUT_PACKAGE = / },
  { file: 'runtime/focus/serve.ts', re: /const FOCUS_RUNTIME_DEPENDENCIES = / },
];

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(path));
    else if (/\.(ts|js|mjs)$/.test(entry.name)) out.push(path);
  }
  return out;
}

describe('peer loads go through injection seams (F2)', () => {
  it('no direct @sentropic/h2a-runtime or @sentropic/track load outside inject-ports.ts', () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(h2aRoot)) {
      const rel = relative(h2aRoot, file);
      if (FILE_ALLOWLIST.has(rel)) continue;
      const lines = readFileSync(file, 'utf8').split('\n');
      lines.forEach((line, index) => {
        if (LINE_ALLOWLIST.some((a) => (a.file === '*' || a.file === rel) && a.re.test(line))) return;
        for (const { name, re } of LOAD_PATTERNS) {
          if (re.test(line)) offenders.push(`${rel}:${index + 1} (${name}): ${line.trim()}`);
        }
      });
    }
    expect(offenders).toEqual([]);
  });
});

describe('routed peer edges behave through their seams (F2)', () => {
  beforeEach(() => resetInjectionsForTesting());
  afterEach(() => resetInjectionsForTesting());

  it('human-output catalog loads via the registered loader seam', async () => {
    registerHumanOutputLoader(async () => ({
      getHumanOutputCatalog: (locale) => ({ locale: locale ?? 'en', strings: { hello: 'Hello' } }),
    }));
    const result = await loadHumanOutputCatalog();
    expect(result).toEqual({ ok: true, catalog: { locale: 'en', strings: { hello: 'Hello' } } });
  });

  it('human-output without registration degrades to the NAMED diagnostic', async () => {
    const result = await loadHumanOutputCatalog();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('human-output-unavailable');
      expect(result.detail).toMatch(/not registered/);
    }
  });

  it('the Track package probe resolves assets through the host resolver', () => {
    registerPeerPackageResolver((specifier) => {
      if (specifier === '@sentropic/track/package.json') return join('host-peers', 'track', 'package.json');
      throw new Error(`Cannot find module '${specifier}'`);
    });
    expect(resolveTrackManifestAsset(join('registry', 'manifest.track.json'))).toBe(
      join('host-peers', 'track', 'registry', 'manifest.track.json'),
    );
  });

  it('the pty actuator does not memoise a pre-registration miss (P13-3)', async () => {
    vi.resetModules();
    const actuator = (await import(
      '../../src/workstation/local/h2a/runtime/drive/pty-actuator.js'
    )) as typeof import('../../src/workstation/local/h2a/runtime/drive/pty-actuator.js');
    const ports = (await import(
      '../../src/workstation/local/h2a/inject-ports.js'
    )) as typeof import('../../src/workstation/local/h2a/inject-ports.js');
    // Probe before the resolver exists: absent, and NOT cached.
    expect(actuator.nativeTerminalOpPath()).toBeUndefined();

    mkdirSync(join(here, '..', '..', 'tmp'), { recursive: true });
    const peerRoot = mkdtempSync(join(here, '..', '..', 'tmp', 'pty-peer-'));
    try {
      const opDir = join(peerRoot, 'dist', 'native-terminal');
      mkdirSync(opDir, { recursive: true });
      const entry = join(peerRoot, 'dist', 'index.js');
      const op = join(opDir, 'op.js');
      writeFileSync(entry, 'export {};\n');
      writeFileSync(op, 'process.stdout.write("{}\\n");\n');
      ports.registerPeerPackageResolver((specifier) => {
        if (specifier === '@sentropic/h2a-runtime') return entry;
        throw new Error(`Cannot find module '${specifier}'`);
      });
      // The same probe after registration resolves (before P14 the
      // pre-registration miss was cached as a permanent null).
      expect(actuator.nativeTerminalOpPath()).toBe(op);
    } finally {
      rmSync(peerRoot, { recursive: true, force: true });
    }
  });
});
