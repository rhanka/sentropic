import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** N2: mirrors `@sentropic/cluster-mesh` `package.json` `engines.node`. */
export const REQUIRED_NODE_ENGINE = '>=24.15.0 <25.0.0 || >=25.9.0';

export interface NodeVersionCheck {
  readonly ok: boolean;
  readonly version: string;
  readonly required: string;
  readonly reason?: string;
}

function parseSemver(raw: string): [number, number, number] | undefined {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(raw.trim());
  if (!m) return undefined;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function cmp(a: [number, number, number], b: [number, number, number]): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

/** Check whether a Node.js version satisfies `>=24.15.0 <25.0.0 || >=25.9.0` (N2). */
export function checkNodeRuntimeVersion(version: string = process.versions.node): NodeVersionCheck {
  const v = parseSemver(version);
  if (!v) return { ok: false, version, required: REQUIRED_NODE_ENGINE, reason: `unparsable node version '${version}'` };
  const in24 = cmp(v, [24, 15, 0]) >= 0 && cmp(v, [25, 0, 0]) < 0;
  const in25Plus = cmp(v, [25, 9, 0]) >= 0;
  if (in24 || in25Plus) return { ok: true, version, required: REQUIRED_NODE_ENGINE };
  return {
    ok: false,
    version,
    required: REQUIRED_NODE_ENGINE,
    reason: `Node ${version} does not satisfy ${REQUIRED_NODE_ENGINE} (use pinned Node >=24.15.0 launcher)`,
  };
}

/** Build deterministic POSIX launcher script pinning an explicit Node >=24.15.0 binary (N2). */
export function renderPinnedLauncherScript(nodeBin: string, cliJsPath: string): string {
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  return `#!/bin/sh\nset -eu\nexec ${q(nodeBin)} ${q(cliJsPath)} "$@"\n`;
}

export function candidatePinnedNodeBins(env: Readonly<Record<string, string | undefined>> = process.env): readonly string[] {
  const home = env['HOME'] || homedir();
  const explicit = env['CLUSTER_MESH_NODE_BIN'];
  return [
    ...(explicit ? [explicit] : []),
    join(home, '.nvm', 'versions', 'node', 'v24.18.0', 'bin', 'node'),
    '/usr/local/bin/node',
    '/usr/bin/node',
  ].filter((p) => existsSync(p));
}
