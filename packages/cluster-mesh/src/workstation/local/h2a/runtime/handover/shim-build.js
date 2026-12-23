import fs from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
// PORT-EDGE: inject (C1): the injected host root supplies the version.
import { tryGetH2aPackageRoot } from '../../inject-ports.js';
import { digest } from './wire.js';
import { validate } from './formats.js';

// Pin metadata to the loaded image, never to the mutable selected-build file.
// This reader loads no CLI, business store, identity key or native module.
// C1: the npm-unmanaged version is the injected host's own version, read
// from <packageRoot>/package.json; this package no longer compiles in an
// h2a version (a compiled copy went stale at every h2a bump and failed
// the thin host's descriptor check on rc.18 and rc.19 alike). Without a
// registered host root, or while the host manifest is unreadable (npm i -g
// replacing the h2a directory), the version stays undefined and the bridge
// announces UNKNOWN_SHIM_VERSION instead of a wrong one.
function hostPackageVersion() {
  const root = tryGetH2aPackageRoot();
  if (!root) return undefined;
  try {
    const manifest = JSON.parse(fs.readFileSync(join(root, 'package.json'), 'utf8'));
    if (manifest?.name !== '@sentropic/h2a' || typeof manifest?.version !== 'string' || manifest.version.length === 0) return undefined;
    return manifest.version;
  } catch { return undefined; }
}
// E1: MCP requires serverInfo.version and the shim inventory requires a
// non-empty shimVersion, so an unreadable version is announced as this
// marker. detectBridgeVersionSkew() always reports it as unknown, never as
// a match. The x-h2a-bridge-version header is optional and stays absent.
export const UNKNOWN_SHIM_VERSION = 'unknown';
export const announcedShimVersion = buildInfo => buildInfo.packageVersion ?? UNKNOWN_SHIM_VERSION;
export function shimBuildInfo() {
  const path = fileURLToPath(import.meta.url);
  const match = /^(.*\/h2a-managed\/[0-9]+\/images\/([a-f0-9]{64}))(?:\/|$)/.exec(path);
  if (!match) return Object.freeze({ packageVersion: hostPackageVersion(), buildId: 'npm-unmanaged' });
  const manifest = validate('manifest', JSON.parse(fs.readFileSync(join(match[1], 'manifest.json'), 'utf8')));
  if (digest(manifest) !== `sha256:${match[2]}` || !manifest.files.some(f => f.type === 'file' && f.path === relative(match[1], path))) throw new Error('shim_image_metadata_mismatch');
  return Object.freeze({ packageVersion: manifest.packageVersion, buildId: manifest.buildId });
}
