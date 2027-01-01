// SPDX-License-Identifier: Apache-2.0
import { existsSync, readFileSync } from 'node:fs';
import { findPackageJSON } from 'node:module';
import { fileURLToPath } from 'node:url';
import { parseReleaseVersion, satisfiesRange } from '../../modules/semver.js';

const BASH = '@sentropic/bash';
const MANIFEST = new URL('../../../package.json', import.meta.url);
const UNREADABLE = 'stp cannot read the package versions of cluster-mesh. Install @sentropic/cluster-mesh again.';

export interface Lacking {
  readonly name: string;
  /** The oldest version stp accepts, and the one its message installs. */
  readonly version: string;
  /** Null when the package is absent, `unreadable` when its manifest is found but cannot be read. */
  readonly found: string | null;
  /** Without Bash, stp still works: it only loses its shell. */
  readonly optional: boolean;
}

/** The versions are written in the manifest of cluster-mesh only: `stpPeers`, and the exact peer of Bash. */
function needed(): Record<string, string> {
  let manifest: { stpPeers?: Record<string, string>; peerDependencies?: Record<string, string> };
  try {
    manifest = JSON.parse(readFileSync(MANIFEST, 'utf8'));
  } catch { throw new Error(UNREADABLE); }
  const versions = { ...manifest.stpPeers, [BASH]: manifest.peerDependencies?.[BASH] };
  if (Object.values(versions).some((version) => typeof version !== 'string' || !version)) throw new Error(UNREADABLE);
  return versions as Record<string, string>;
}

export function installedVersion(name: string, base: string | URL = import.meta.url): string | null {
  let path: string | undefined;
  try { path = findPackageJSON(name, base); } catch { return null; }
  if (!path) return null;
  try {
    return (JSON.parse(readFileSync(path, 'utf8')) as { version: string }).version;
  } catch { return 'unreadable'; }
}

/** A needed prerelease is the exact version stp was written for; the loader also accepts its release and newer ones. */
function accepts(found: string | null, version: string): boolean {
  if (found === null || found === 'unreadable') return false;
  if (found === version) return true;
  if (!version.includes('-')) return satisfiesRange(found, `^${version}`);
  const wanted = parseReleaseVersion(version.slice(0, version.indexOf('-')));
  const released = parseReleaseVersion(found);
  return wanted !== undefined && released !== undefined &&
    (released[0] > wanted[0] || (released[0] === wanted[0] &&
      (released[1] > wanted[1] || (released[1] === wanted[1] && released[2] >= wanted[2]))));
}

/** Reads manifests only: no optional peer is loaded here. */
export function lackingPeers(names?: readonly string[], installed = installedVersion): Lacking[] {
  return Object.entries(needed()).filter(([name]) => !names || names.includes(name)).flatMap(([name, version]) => {
    const found = installed(name);
    return accepts(found, version) ? [] : [{ name, version, found, optional: name === BASH }];
  });
}

/** A global `node_modules` has no manifest above it; that of a project has one. */
function isGlobal(path: string): boolean {
  const parts = path.split(/[\\/]/);
  const at = parts.indexOf('node_modules');
  return at > 0 && (parts.slice(0, at).includes('global') || !existsSync(`${parts.slice(0, at).join('/')}/package.json`));
}

function installLine(lacking: readonly { name: string; version: string }[], path: string): string {
  const manager = path.split(/[\\/]/).includes('.pnpm') ? 'pnpm add' : 'npm install';
  return `Install: ${manager} ${isGlobal(path) ? '-g ' : ''}${lacking.map(({ name, version }) => `${name}@${version}`).join(' ')}`;
}

/** The command that reinstalls one package beside cluster-mesh, with the version its manifest requires. */
export function reinstallCommand(name: string, path = fileURLToPath(MANIFEST)): string {
  const version = needed()[name];
  if (!version) throw new Error(UNREADABLE);
  return installLine([{ name, version }], path);
}

/** One message for all of them, with the command that installs them. */
export function peersMessage(lacking: readonly Lacking[], path = fileURLToPath(MANIFEST)): string {
  return [`stp needs ${lacking.length === 1 ? 'a package' : `${lacking.length} packages`} beside cluster-mesh:`,
    ...lacking.map(({ name, version, found }) =>
      `  ${name} ${version.includes('-') ? version : `^${version}`} (${found === null ? 'not installed' : found === 'unreadable' ? 'unreadable' : `${found} is installed`})`),
    installLine(lacking, path)].join('\n');
}
