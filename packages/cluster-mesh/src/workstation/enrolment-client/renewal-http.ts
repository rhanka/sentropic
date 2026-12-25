import { createPrivateKey, randomBytes } from 'node:crypto';
import {
  ENROLMENT_WIRE_ROUTES as routes, parseEnrolmentStatusOutcome, parseRefreshChallengeOutcome,
  parseRefreshOutcome, signEnrolmentStatusRequest, signRefreshRequest,
  type ClientMetaTuple, type RefreshChallengeRequest, type RefreshOutcome,
} from '../../node-enrolment/wire.js';
import { readBoundedText } from './oauth-pkce.js';

export const renewalAdvice = {
  'enrolment-hard-expired': 'Pairing expired. Pair this workstation again.',
  'enrolment-refresh-expired': 'The offline renewal window closed. Pair this workstation again.',
  'enrolment-revoked': 'This workstation was revoked. Pair it again only if authorized.',
  'step-up-required': 'Confirm verification on the site to resume control. This workstation will check again automatically.',
  'refresh-refused': 'The site refused renewal. Check the pairing and verification status on the site.',
  'refresh-bad-signature': 'The site rejected the workstation key. Check the pairing.',
  'refresh-nonce-invalid': 'The site repeatedly rejected its renewal challenge. Check the site configuration.',
  'refresh-invalid': 'The renewal response was invalid. Check the site configuration.',
  'node-key-unavailable': 'The paired key is missing or changed. Check the workstation keyring.',
  'v1-timebox-expired': 'The site reached its deployment deadline. Check the site before reconnecting.',
  'refresh-unavailable': 'The site remained unavailable. Check connectivity before reconnecting.',
} as const;

export type RenewalReason = keyof typeof renewalAdvice;

export function renewalReason(code?: string): RenewalReason | undefined {
  if (code === 'public-key-revoked') return 'enrolment-revoked';
  if (code === 'identity-mismatch') return 'refresh-refused';
  return code && Object.hasOwn(renewalAdvice, code) ? code as RenewalReason : undefined;
}
export type RenewalFailure =
  | { kind: 'cancelled' }
  | { kind: 'retry'; afterMs?: number; stepUp?: boolean; refused?: boolean }
  | { kind: 'stop'; reason: RenewalReason };

export interface RenewalRequest {
  binding: RefreshChallengeRequest;
  privateKeyPem: string;
  now(): number;
  enabled(): boolean;
  signal: AbortSignal;
  force?: boolean;
  checkStepUp?: boolean;
  fetchImpl?: typeof fetch;
}

export function validLease(lease: RefreshOutcome): boolean {
  const link = Date.parse(lease.linkAuthExpiresAt);
  const window = Date.parse(lease.refreshExpiresAt);
  return Date.parse(lease.lastRefreshedAt) <= Date.parse(lease.serverTime) &&
    Date.parse(lease.serverTime) < link && link <= window && window <= Date.parse(lease.hardExpiresAt);
}

function failure(status: number, body?: Record<string, unknown>): RenewalFailure {
  // Only the signed proof route can decide the fate of a pairing.
  const code = body?.code;
  if (body?.retryable !== true) {
    if (status === 403 && (code === 'enrolment-revoked' || code === 'enrolment-hard-expired' ||
        code === 'enrolment-refresh-expired')) return { kind: 'stop', reason: code };
    if (status === 401 && code === 'refresh-bad-signature') return { kind: 'stop', reason: code };
    if (status === 404 && code === 'unknown-enrolment') return { kind: 'stop', reason: 'refresh-refused' };
  }
  const seconds = body?.retryAfterSec;
  return { kind: 'retry', afterMs: typeof seconds === 'number' ? Math.min(3_600, seconds) * 1000 : 0 };
}

export async function exchangeRenewal(
  opts: RenewalRequest, clientMeta: ClientMetaTuple, cached?: { lease: RefreshOutcome; due: number },
): Promise<RenewalFailure | { kind: 'success'; lease: RefreshOutcome; cached?: boolean }> {
  const { binding, signal } = opts;
  const url = URL.canParse(binding.endpoint) ? new URL(binding.endpoint) : null;
  if (!url || binding.endpoint !== `wss://${url.host}/trunk/v1`) return { kind: 'stop', reason: 'refresh-invalid' };
  const enabled = () => !signal.aborted && opts.enabled();
  const post = async (path: string, payload: unknown) => {
    const request = new AbortController();
    const abort = () => request.abort();
    const timer = setTimeout(abort, 10_000);
    signal.addEventListener('abort', abort, { once: true });
    try {
      const reply = await (opts.fetchImpl ?? fetch)(`https://${url.host}${path}`, {
        method: 'POST', redirect: 'error', credentials: 'omit', cache: 'no-store',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
        signal: request.signal,
      });
      const text = await readBoundedText(reply);
      // An interrupted response can hide a committed renewal.
      let body: Record<string, unknown> | undefined;
      try {
        const value: unknown = JSON.parse(text ?? '');
        if (value && typeof value === 'object' && !Array.isArray(value)) body = value as Record<string, unknown>;
      } catch { /* Use the HTTP status. Never expose response bytes. */ }
      return { status: reply.status, body };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
    }
  };
  if (!enabled()) return { kind: 'cancelled' };
  const start = await post(routes.refreshChallenge, binding);
  if (!enabled()) return { kind: 'cancelled' };
  const challenge = start.status === 200 && parseRefreshChallengeOutcome(start.body);
  if (!challenge) return failure(0, start.body);
  const server = Date.parse(challenge.serverTime);
  if (Date.parse(challenge.expiresAt) <= server) return { kind: 'retry' };
  // Recheck the winner's schedule against site time, even across a reboot.
  const reuse = cached && !opts.force && server >= Date.parse(cached.lease.serverTime) && server < cached.due;
  if (reuse && !opts.checkStepUp && !cached.lease.stepUpRequired) {
    return { kind: 'success', lease: { ...cached.lease, serverTime: challenge.serverTime }, cached: true };
  }
  const key = createPrivateKey(opts.privateKeyPem);
  // Between renewals, ask for status without spending a committed proof
  // or moving the lease. The challenge supplies time even after suspend.
  const reply = reuse ? null : await post(routes.refresh, signRefreshRequest({
    ...binding, clientMeta, refreshNonce: challenge.refreshNonce, clientTime: new Date(opts.now()).toISOString(),
  }, key));
  if (!enabled()) return { kind: 'cancelled' };
  if (!reply || (reply.status === 403 && reply.body?.code === 'refresh-refused')) {
    let stepUp = !reply;
    try {
      const status = await post(routes.status, signEnrolmentStatusRequest({
        ...binding, clientTime: challenge.serverTime, nonce: randomBytes(16).toString('base64url'),
      }, key));
      const result = status.status === 200 && parseEnrolmentStatusOutcome(status.body);
      if (result && result.enrolmentRef === binding.enrolmentRef) {
        if (result.status === 'revoked') return { kind: 'stop', reason: 'enrolment-revoked' };
        if (result.status === 'hard-expired') return { kind: 'stop', reason: 'enrolment-hard-expired' };
        if (!reply && cached && result.status === 'active' && typeof result.stepUpRequired === 'boolean' &&
            Date.parse(result.serverTime) >= server) {
          return { kind: 'success', cached: true, lease: {
            ...cached.lease, serverTime: challenge.serverTime, stepUpRequired: result.stepUpRequired,
          } };
        }
        if (result.stepUpRequired) stepUp = true;
      }
    } catch { /* No conclusive answer. */ }
    return { kind: 'retry', afterMs: 60_000, stepUp, refused: !!reply };
  }
  if (reply.status !== 200) return failure(reply.status, reply.body);
  const lease = parseRefreshOutcome(reply.body);
  if (!lease || !validLease(lease) || Date.parse(lease.lastRefreshedAt) < server ||
      (cached && Date.parse(lease.lastRefreshedAt) < Date.parse(cached.lease.lastRefreshedAt))) {
    return { kind: 'retry' };
  }
  return { kind: 'success', lease };
}
