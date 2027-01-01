// SPDX-License-Identifier: Apache-2.0
import { existsSync, readFileSync } from 'node:fs';
import { findPackageJSON } from 'node:module';
import { fileURLToPath } from 'node:url';
import { satisfiesRange } from '../../modules/semver.js';

const BASH = '@sentropic/bash';
const MANIFEST = new URL('../../../package.json', import.meta.url);

export interface Lacking {
  readonly name: string;
  /** The oldest version stp accepts, and the one its message installs. */
  readonly version: string;
  /** Null when the package is absent. */
  readonly found: string | null;
  /** Without Bash, stp still works: it only loses its shell. */
  readonly optional: boolean;
}

/** The versions are written in the manifest of cluster-mesh only: `stpPeers`, and the exact peer of Bash. */
function needed(): Record<string, string> {
  const { stpPeers, peerDependencies } = JSON.parse(readFileSync(MANIFEST, 'utf8')) as
    { stpPeers: Record<string, string>; peerDependencies: Record<string, string> };
  return { ...stpPeers, [BASH]: peerDependencies[BASH]! };
}

function installedVersion(name: string): string | null {
  try {
    const path = findPackageJSON(name, import.meta.url);
    return path ? (JSON.parse(readFileSync(path, 'utf8')) as { version: string }).version : null;
  } catch { return null; }
}

/** Reads manifests only: no optional peer is loaded here. */
export function lackingPeers(names?: readonly string[], installed = installedVersion): Lacking[] {
  return Object.entries(needed()).filter(([name]) => !names || names.includes(name)).flatMap(([name, version]) => {
    const found = installed(name);
    return found === version || satisfiesRange(found, `^${version}`) ? [] : [{ name, version, found, optional: name === BASH }];
  });
}

/** A global `node_modules` has no manifest above it; that of a project has one. */
function isGlobal(path: string): boolean {
  const at = path.indexOf('/node_modules/');
  return at !== -1 && !existsSync(`${path.slice(0, at)}/package.json`);
}

/** One message for all of them, with the command that installs them. */
export function peersMessage(lacking: readonly Lacking[], path = fileURLToPath(MANIFEST)): string {
  return [`stp needs ${lacking.length === 1 ? 'a package' : `${lacking.length} packages`} beside cluster-mesh:`,
    ...lacking.map(({ name, version, found }) =>
      `  ${name} ${version.includes('-') ? version : `^${version}`} (${found ? `${found} is installed` : 'not installed'})`),
    `Install: npm install ${isGlobal(path) ? '-g ' : ''}${lacking.map(({ name, version }) => `${name}@${version}`).join(' ')}`].join('\n');
}
