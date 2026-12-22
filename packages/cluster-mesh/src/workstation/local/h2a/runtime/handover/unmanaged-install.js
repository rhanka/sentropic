// Physical observation of an unmanaged (`npm i -g`) installation and the
// passive drift sensor of a running central. Observation only: this module
// never grants admission, selection or authority.
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { digest } from './wire.js';
import { inspectLegacyInstallation, assertLegacyInstallationUnchanged } from '../upgrade/physical-installation.js';

const NPM_ENTRY = /^(.*)\/lib\/node_modules\/@sentropic\/h2a\/dist\/bin\.js$/;

/** npm -g layout of an entrypoint, or undefined for a managed image / dev checkout. */
export function npmLayoutOf(entry) {
  let absolute;
  try { absolute = fs.realpathSync(entry); } catch { return undefined; }
  const match = absolute.match(NPM_ENTRY);
  if (!match) return undefined;
  let prefix;
  try { prefix = fs.realpathSync(match[1]); } catch { return undefined; }
  const packageDirectory = join(prefix, 'lib/node_modules/@sentropic/h2a');
  return { prefix, packageDirectory, entrypoint: join(packageDirectory, 'dist/bin.js'),
    packageJson: join(packageDirectory, 'package.json'), commandPath: join(prefix, 'bin/h2a') };
}

const sha256 = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');

/** Version + content fingerprint of the files an npm -g upgrade replaces. */
export function fingerprint(layout) {
  const metadata = fs.readFileSync(layout.packageJson);
  const entry = fs.readFileSync(layout.entrypoint);
  let packageVersion;
  try { packageVersion = JSON.parse(metadata.toString('utf8')).version; } catch { packageVersion = undefined; }
  if (typeof packageVersion !== 'string' || !packageVersion) throw new Error('installation_metadata_invalid');
  return { packageVersion, entryDigest: digest({ metadata: sha256(metadata), entry: sha256(entry) }) };
}

function stamp(path) {
  try {
    const info = fs.lstatSync(path);
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
  } catch (error) { return `missing:${error.code ?? 'unknown'}`; }
}

/**
 * Strict physical precheck of the installed payload: UPG trust, nlink === 1,
 * SemVer, command link, and two identical stat + SHA-256 passes. A payload
 * being rewritten by `npm i -g` is refused as retryable
 * `legacy_installation_changed`.
 */
export function inspectInstalledPayload(entry) {
  const layout = npmLayoutOf(entry);
  if (!layout) throw new Error('installation_layout_unsupported');
  // npm -g under umask 0002 writes 0775/0664: accepted only for a proven
  // exclusive User Private Group (same rule as the prefix trust check).
  const evidence = inspectLegacyInstallation({ prefix: layout.prefix, entrypoint: layout.entrypoint, legacyPrefix: layout.prefix,
    allowUserPrivateGroup: true });
  assertLegacyInstallationUnchanged(evidence);
  return { layout, evidence, evidenceDigest: digest(evidence), packageVersion: evidence.packageVersion,
    entryDigest: digest({ metadata: evidence.metadata.digest, entry: evidence.entry.digest }) };
}

/**
 * Passive drift sensor: one lstat of package.json per poll (default 30 s);
 * content is re-read only when that stamp moves. `stableSince` records how
 * long the same installed fingerprint has been observed (auto-handover gate).
 */
export class DriftSensor {
  /** @param {*} options */
  constructor({ entry, servedVersion, pollMs = 30_000, now = Date.now, onObserve } = {}) {
    this.layout = npmLayoutOf(entry);
    this.servedVersion = servedVersion;
    this.pollMs = pollMs; this.now = now; this.onObserve = onObserve;
    this.lastStamp = undefined; this.installed = undefined; this.error = undefined;
    this.checkedAt = undefined; this.stableSince = undefined; this.timer = undefined;
    this.served = undefined;
    if (this.layout) {
      try { this.served = fingerprint(this.layout); } catch (error) { this.error = error.message; }
      if (this.served && this.served.packageVersion !== servedVersion) {
        // Files were already replaced before this generation finished booting.
        this.served = { packageVersion: servedVersion, entryDigest: null };
      }
    }
  }
  poll() {
    if (!this.layout) return this.snapshot();
    const now = this.now(), observed = stamp(this.layout.packageJson);
    this.checkedAt = now;
    if (observed !== this.lastStamp || !this.installed) {
      this.lastStamp = observed;
      try {
        const next = fingerprint(this.layout);
        if (!this.installed || next.entryDigest !== this.installed.entryDigest) this.stableSince = now;
        this.installed = next; this.error = undefined;
      } catch (error) {
        this.installed = undefined; this.stableSince = undefined; this.error = error.message;
      }
    }
    const snapshot = this.snapshot();
    try { this.onObserve?.(snapshot); } catch { /* sensor observers never break the poll */ }
    return snapshot;
  }
  snapshot() {
    if (!this.layout) {
      return { installation: 'unsupported', servedVersion: this.servedVersion, installedVersion: null,
        entryDigest: null, installedEntryDigest: null, driftDetected: false, checkedAt: this.checkedAt ?? null, stableForMs: null };
    }
    const installed = this.installed;
    const driftDetected = Boolean(installed && (installed.packageVersion !== this.servedVersion ||
      (this.served?.entryDigest && installed.entryDigest !== this.served.entryDigest)));
    return { installation: 'npm-global', servedVersion: this.servedVersion, installedVersion: installed?.packageVersion ?? null,
      entryDigest: this.served?.entryDigest ?? null, installedEntryDigest: installed?.entryDigest ?? null, driftDetected,
      checkedAt: this.checkedAt ?? null, stableForMs: installed && this.stableSince !== undefined ? Math.max(0, (this.checkedAt ?? this.now()) - this.stableSince) : null,
      ...(this.error ? { error: this.error } : {}) };
  }
  start() {
    if (!this.layout || this.timer) return this;
    this.poll();
    this.timer = setInterval(() => this.poll(), this.pollMs);
    this.timer.unref?.();
    return this;
  }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = undefined; }
}
