import { createHash, createPublicKey } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import {
  clientFamilyOf, isBoundedClientMeta, parseRefreshChallengeRequest, parseRefreshOutcome, rawPublicKeyBase64,
  type RefreshChallengeRequest, type RefreshOutcome,
} from '../../node-enrolment/wire.js';
import { writeAtomicSecretFile } from '../profile/store.js';
import { withLock } from '../shared/locks.js';
import { exchangeRenewal, validLease, type RenewalFailure, type RenewalRequest } from './renewal-http.js';

export interface RenewalOptions extends RenewalRequest {
  directory: string;
  random(): number;
  clientVersion?: string;
}

export type RenewalResult = RenewalFailure | { kind: 'renewed'; lease: RefreshOutcome; due: number };

// Nothing in this file grants access. It only prevents duplicate signed
// refreshes when workers share the keyring or a worker restarts.
function receiptPath(directory: string, binding: RefreshChallengeRequest, publicKey: string) {
  const id = createHash('sha256').update(JSON.stringify([binding.meshId, binding.endpoint,
    binding.tenantId, binding.enrolmentRef, binding.nodeId, publicKey])).digest('hex');
  return join(directory, 'remote', 'renewals', id + '.json');
}

function readReceipt(path: string, family: string) {
  try {
    const record = JSON.parse(readFileSync(path, 'utf8'));
    const lease = parseRefreshOutcome(record.lease);
    const due = record.due;
    if (record.family === family && lease && !lease.stepUpRequired && validLease(lease) && Number.isSafeInteger(due) &&
        due > Date.parse(lease.serverTime) && due <= Date.parse(lease.linkAuthExpiresAt)) {
      return { lease, due };
    }
  } catch { /* Missing or damaged scheduling hints require a fresh proof. */ }
  return undefined;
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
  const path = receiptPath(opts.directory, binding, rawPublicKeyBase64(createPublicKey(opts.privateKeyPem)));
  const clientVersion = opts.clientVersion ?? createRequire(import.meta.url)('../../../package.json').version;
  const clientMeta = { clientVersion, platform: process.platform, arch: process.arch };
  if (!isBoundedClientMeta(clientMeta)) return { kind: 'stop', reason: 'refresh-invalid' };
  const family = createHash('sha256').update(JSON.stringify([
    clientFamilyOf(clientMeta), clientMeta.platform, clientMeta.arch,
  ])).digest('hex');
  try {
    mkdirSync(join(opts.directory, 'remote', 'renewals'), { mode: 0o700, recursive: true });
    // A sleeping holder is still alive. Reclaim only with proof of death.
    return await withLock<RenewalResult>(path + '.lock', async () => {
      const cached = readReceipt(path, family);
      const result = await exchangeRenewal({ ...opts, binding }, clientMeta, cached);
      if (!enabled()) return { kind: 'cancelled' };
      if (result.kind !== 'success') return result;
      const lease = result.lease;
      const due = result.cached && cached ? cached.due : renewalTime(lease, opts.random());
      if (!Number.isSafeInteger(due) || due <= Date.parse(lease.serverTime)) {
        return { kind: 'stop', reason: 'refresh-invalid' };
      }
      if (!result.cached) writeAtomicSecretFile(path, JSON.stringify({ lease, due, family }));
      return { kind: 'renewed', lease, due };
    }, { timeoutMs: 25_000, signal: opts.signal });
  } catch {
    return enabled() ? { kind: 'retry' } : { kind: 'cancelled' };
  }
}
