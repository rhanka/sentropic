import { createHash, createPublicKey } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import {
  clientFamilyOf, enrolmentFingerprint, isBoundedClientMeta, parseRefreshChallengeRequest, parseRefreshOutcome, rawPublicKeyBase64,
  type RefreshChallengeRequest, type RefreshOutcome,
} from '../../node-enrolment/wire.js';
import { writeAtomicSecretFile } from '../profile/store.js';
import { withLock } from '../shared/locks.js';
import { findPairing } from './enrolment-record.js';
import { exchangeRenewal, validLease, type RenewalFailure, type RenewalRequest } from './renewal-http.js';

export interface RenewalOptions extends RenewalRequest {
  directory: string;
  random(): number;
  clientVersion?: string;
}

export type RenewalResult = RenewalFailure | { kind: 'renewed'; lease: RefreshOutcome; due: number; cached?: boolean };

// Nothing in this file grants access. It only prevents duplicate signed
// refreshes when workers share the keyring or a worker restarts.
function receiptPath(directory: string, binding: RefreshChallengeRequest, publicKey: string) {
  const id = createHash('sha256').update(JSON.stringify([binding.meshId, binding.endpoint,
    binding.tenantId, binding.enrolmentRef, binding.nodeId, publicKey])).digest('hex');
  return join(directory, 'remote', 'renewals', id + '.json');
}

function readReceipt(path: string) {
  try {
    const record = JSON.parse(readFileSync(path, 'utf8'));
    const lease = parseRefreshOutcome(record.lease);
    const due = record.due;
    if (typeof record.family === 'string' && lease && validLease(lease) && Number.isSafeInteger(due) &&
        due > Date.parse(lease.serverTime) && due <= Date.parse(lease.linkAuthExpiresAt)) {
      const accepted = !lease.stepUpRequired && typeof record.clientVersion === 'string' ? record.clientVersion : undefined;
      return { lease, due, family: record.family as string, accepted };
    }
  } catch { /* Missing or damaged scheduling hints require a fresh proof. */ }
  return undefined;
}

/** The last renewal saved for this pairing and key. The file carries no signature: the caller checks its ends. */
export function findRenewal(directory: string, binding: RefreshChallengeRequest, privateKeyPem: string) {
  const path = receiptPath(directory, binding, rawPublicKeyBase64(createPublicKey(privateKeyPem)));
  const receipt = readReceipt(path);
  return receipt && { path, ...receipt };
}

// A legacy site knows only the major family. Preserve that family without
// ever presenting a different client name as an upgrade.
function renewalVersion(paired?: string, current?: string): string {
  const version = /^(?:(.+)\/)?(\d+)(?:\.|$)/;
  const previous = paired && version.exec(paired);
  const running = current && version.exec(current);
  // All pairings without a recorded version used the bare package version sent by cluster-mesh 0.48.4.
  if (paired === undefined && current && running?.[1] === 'h2a') return current.slice('h2a/'.length);
  // The Remote worker may be hosted by h2a, but it renews the cluster-mesh client's enrolment.
  if (paired && previous?.[1] === 'cluster-mesh' && running?.[1] !== 'cluster-mesh') return paired;
  // Only h2a also reports bare versions. The site includes the prefix in its family.
  if (paired && previous && running && (previous[1] ?? 'h2a') === (running[1] ?? 'h2a')) {
    if (previous[1] !== running[1] || previous[2] !== running[2]) return paired;
  }
  return current ?? paired ?? createRequire(import.meta.url)('../../../package.json').version;
}

export function renewalTime(lease: RefreshOutcome, random: number): number {
  const from = Date.parse(lease.lastRefreshedAt);
  const until = Date.parse(lease.linkAuthExpiresAt);
  // Once the grant reaches the hard end, no signature can extend it.
  if (until === Date.parse(lease.hardExpiresAt)) return until;
  return from + Math.round((until - from) * (0.45 + 0.1 * Math.min(1, Math.max(0, random))));
}

export async function renewPairing(opts: RenewalOptions): Promise<RenewalResult> {
  const binding = parseRefreshChallengeRequest(opts.binding);
  if (!binding) return { kind: 'stop', reason: 'refresh-invalid' };
  const enabled = () => !opts.signal.aborted && opts.enabled();
  if (!enabled()) return { kind: 'cancelled' };
  const publicKey = rawPublicKeyBase64(createPublicKey(opts.privateKeyPem));
  const path = receiptPath(opts.directory, binding, publicKey);
  const fingerprint = enrolmentFingerprint(Buffer.from(publicKey, 'base64'));
  try {
    mkdirSync(join(opts.directory, 'remote', 'renewals'), { mode: 0o700, recursive: true });
    // A sleeping holder is still alive. Reclaim only with proof of death.
    return await withLock<RenewalResult>(path + '.lock', async () => {
      const record = findPairing(opts.directory, binding, fingerprint);
      const receipt = readReceipt(path);
      const clientVersion = renewalVersion(record?.clientVersion ?? receipt?.accepted, opts.clientVersion);
      const clientMeta = { clientVersion, platform: process.platform, arch: process.arch };
      if (!isBoundedClientMeta(clientMeta)) return { kind: 'stop', reason: 'refresh-invalid' };
      const family = createHash('sha256').update(JSON.stringify([
        clientFamilyOf(clientMeta), clientMeta.platform, clientMeta.arch,
      ])).digest('hex');
      const cached = receipt?.family === family ? receipt : undefined;
      const result = await exchangeRenewal({ ...opts, binding }, clientMeta, cached);
      if (!enabled()) return { kind: 'cancelled' };
      if (result.kind !== 'success') return result;
      // Persist the earliest absolute end as well as holding it in memory.
      // A restarted worker must never extend a previous grant.
      let lease = result.lease;
      for (const end of [record?.hardExpiresAt, receipt?.lease.hardExpiresAt]) {
        if (end && Date.parse(end) < Date.parse(lease.hardExpiresAt)) {
          const clamp = (date: string) => Date.parse(date) > Date.parse(end) ? end : date;
          lease = { ...lease, hardExpiresAt: end, linkAuthExpiresAt: clamp(lease.linkAuthExpiresAt),
            refreshExpiresAt: clamp(lease.refreshExpiresAt) };
        }
      }
      if (!validLease(lease)) return { kind: 'retry' };
      const due = result.cached && cached
        ? Math.min(cached.due, Date.parse(lease.linkAuthExpiresAt)) : renewalTime(lease, opts.random());
      if (!Number.isSafeInteger(due) || due <= Date.parse(lease.serverTime)) return { kind: 'retry' };
      // A pre-version ceremony can learn its family on the first accepted
      // renewal. A pending step-up is never evidence of an accepted client.
      const learned = !record?.clientVersion && !lease.stepUpRequired ? clientVersion : undefined;
      if (!result.cached || lease !== result.lease || lease.stepUpRequired !== cached?.lease.stepUpRequired ||
          learned !== cached?.accepted) {
        writeAtomicSecretFile(path, JSON.stringify({ lease, due, family, clientVersion: learned }));
      }
      return { kind: 'renewed', lease, due, cached: result.cached };
    }, { timeoutMs: 25_000, signal: opts.signal });
  } catch {
    return enabled() ? { kind: 'retry' } : { kind: 'cancelled' };
  }
}
