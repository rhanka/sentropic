import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Context, Hono } from 'hono';
import { accepts } from 'hono/accepts';
import { stepUpPages } from '../ui/step-up/labels.ts';
import type { StepUpCeremonyBackend } from '../auth/auth-hono-adapter.ts';
import { stepUpInitiation } from '../auth/auth-hono-adapter.ts';
import type { StepUpIntent } from '../auth/step-up-start.ts';
import type { BrokerAudit } from '../audit/broker.ts';
import type { BrokerClock, BrowserSession } from '../broker/protocol.ts';
import { systemClock } from '../broker/protocol.ts';
import type { StepUpGatePort, StepUpPurpose } from '../ports/remote.ts';
import type { ControlStateStore } from './control-state-store.ts';

export const reactivatePath = '/api/v1/reactivate';
export const quarantineRecoverPath = '/api/v1/quarantine/recover';
/** The single ceremony entry point (§2.4). `GET /auth/step-up/launch` is gone. */
export const stepUpStartPath = '/auth/step-up/start';
/** Inert without a same-origin opener handoff: it carries no target of its own. */
export const stepUpBlankPath = '/auth/step-up/blank';
export const stepUpDonePath = '/auth/step-up/done';

/**
 * What the route needs from the broker. Deliberately narrow: the route never
 * mints a challenge, never reads a `targetId` from the request, and never
 * decides an `op` — it pops a challenge the broker already stored on a
 * connection and lets the stored `op` drive everything.
 */
export interface RecoveryChallengeView {
  readonly op: 'reactivate' | 'resume-after-unclean' | 'unquarantine';
  readonly connectionId: string;
  readonly siteSessionId: string;
  readonly userId: string;
  readonly recoveryChallengeId: string;
  readonly stateGeneration: number;
  readonly targetId: string;
  /** r4: the authorization fence captured at issuance, rechecked after awaits. */
  readonly authorizationFence: number;
}

export interface RecoveryRouteDeps {
  /**
   * r4 M2: reserves the challenge for ONE consumption attempt (`checking`)
   * without removing it; `undefined` when unknown, expired, already reserved,
   * consumed, cancelled or captured under an invalidated fence.
   */
  reserveRecoveryChallenge(id: string): RecoveryChallengeView | undefined;
  /** Abandons a reservation without consuming anything (back to `started`). */
  releaseRecoveryChallenge(id: string): void;
  /** Definitive outcome: the challenge is spent and leaves the registry. */
  completeRecoveryChallenge(id: string, outcome: 'consumed' | 'cancelled'): void;
  /** MAJOR-5: `true` while a concurrent execution holds this challenge. */
  isRecoveryChallengeContended(id: string): boolean;
  /** MAJOR-5: the broker's current authorization fence, rechecked after awaits. */
  authorizationFence(): number;
  /** MAJOR-5: republish `conn.state` after a successful recovery. */
  refreshConnState(): void;
  /** `true` while the requesting connection is still open and bound. */
  isConnectionLive(connectionId: string, siteSessionId: string): boolean;
  /** Burns a `startTicket` and answers the server-derived ceremony identity. */
  redeemStartTicket(ticket: unknown): RedeemedStartTicket;
}

/**
 * What `POST /auth/step-up/start` may learn from a ticket; never a client value.
 * The intent is server-side only — it is never serialized into a response.
 */
export type RedeemedStartTicket =
  | { readonly ok: true; readonly purpose: StepUpPurpose; readonly targetId: string; readonly intent: StepUpIntent }
  | { readonly ok: false };

export interface ControlRoutesOptions {
  readonly origin: string;
  readonly meshId: 'remote-preprod' | 'remote-prod';
  readonly tenantId: 'sentropic';
  readonly keyFingerprint: string;
  readonly uiDistDir: string;
  readonly csp: string;
  readonly audit: BrokerAudit;
  readonly controlState: ControlStateStore;
  readonly stepUpGate: StepUpGatePort;
  readonly recovery: RecoveryRouteDeps;
  /**
   * The auth-hono 0.19.0 ceremony surface. `POST /auth/step-up/start`
   * forwards the library's own `beginStepUp` response untouched.
   */
  readonly stepUpCeremony: StepUpCeremonyBackend;
  readonly verifyOwnerSession: (request: Request) => Promise<BrowserSession | null>;
  /** §4.3.9: `false` while the broker generation is unconfirmed. */
  readonly isGenerationConfirmed?: () => boolean;
  /** r4 §4.3.9: `false` until the predecessor barrier completed and the watermark committed. */
  readonly barrierComplete?: () => boolean;
  /** r4 §4.3.7 AUTHORITY: `false` while the generation-authority window is not valid. */
  readonly authorityValid?: () => boolean;
  /** r4 §4.3.7 AUTHORITY: absolute end of the request-anchored authority window, `null` when unknown. */
  readonly authorityExpiresAtMs?: () => number | null | undefined;
  /** r4 §4.3.2 AUTHORITY: `false` while no qualified clock sample is available. */
  readonly clockQualified?: () => boolean;
  /** r4 §4.3.8: the (brokerGeneration, bootId) pair the permissive CAS is armed with. */
  readonly brokerCaller?: () => { readonly brokerGeneration: number; readonly bootId: string } | undefined;
  readonly clock?: BrokerClock;
  readonly auditTimeoutMs?: number;
}

/**
 * MAJOR-5: the frozen recovery contract has exactly four execution outcomes.
 * Every store/gate refusal maps onto them at this boundary: a dead key means
 * key rotation (409), a cleared latch means the state moved (409), and any
 * store or availability failure is `recovery-unavailable` (503).
 */
function mapPermitRefusal(reason: string): { code: string; status: 409 | 503 } {
  if (reason === 'key-rotation-required') return { code: 'key-rotation-required', status: 409 };
  if (reason === 'refused-state-changed') return { code: 'refused-state-changed', status: 409 };
  if (reason === 'public-key-revoked') return { code: 'key-rotation-required', status: 409 };
  if (reason === 'invalid-state') return { code: 'refused-state-changed', status: 409 };
  return { code: 'recovery-unavailable', status: 503 };
}

/**
 * MAJOR-5: every step-up gate refusal maps onto the frozen execution codes.
 * `step-up-required` (no proof yet) stays 202 pending; store outages are
 * 503; every other definitive gate refusal — spent, mismatched or expired
 * proof — is 409 `refused-state-changed`, so a polling client never sees a
 * code outside the frozen table.
 */
function mapStepUpRefusal(reason: string): { code: string; status: 202 | 409 | 503 } {
  if (reason === 'step-up-required') return { code: 'step-up-pending', status: 202 };
  if (reason === 'step-up-store-unavailable') return { code: 'recovery-unavailable', status: 503 };
  if (reason === 'key-rotation-required' || reason === 'public-key-revoked') {
    return { code: 'key-rotation-required', status: 409 };
  }
  return { code: 'refused-state-changed', status: 409 };
}

function jsonResponse(body: Record<string, unknown>, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

function htmlResponse(html: string, csp: string): Response {
  return new Response(html, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': csp,
      'X-Content-Type-Options': 'nosniff',
      // `same-origin` preserves the `Origin` header on the popup's same-origin
      // `POST /auth/step-up/start` form submit in Chromium (`no-referrer`
      // forces `Origin: null`) while still withholding `Referer` cross-origin.
      'Referrer-Policy': 'same-origin',
      'Cache-Control': 'no-store',
    },
  });
}

/**
 * §2.4: every failure of the ceremony entry is the same generic answer, so the
 * route is not an oracle for "this ticket exists" or "this ticket was used".
 */
function startRefused(): Response {
  return jsonResponse({ ok: false, code: 'step-up-start-refused' }, 400);
}

async function loadPopupHtml(uiDistDir: string, page: 'blank' | 'done', context: Context): Promise<string> {
  const lang = accepts(context, {
    header: 'Accept-Language',
    supports: ['fr', 'en'],
    default: 'fr',
    match(ranges, config) {
      for (const range of ranges) {
        const base = range.type.toLowerCase().split('-')[0];
        if (range.q > 0 && config.supports.includes(base)) return base;
      }
      return config.default;
    },
  });
  const { title, status } = stepUpPages[lang === 'en' ? 'en' : 'fr'][page];
  const filename = page + '.html';
  // The runtime image also ships the source templates. Keep the fallback identical.
  const template = await readFile(resolve(uiDistDir, 'auth/step-up', filename), 'utf8')
    .catch(() => readFile(new URL('../ui/step-up/' + filename, import.meta.url), 'utf8'));
  return template.replace('{{lang}}', lang).replaceAll('{{title}}', title).replace('{{status}}', status);
}

/**
 * Mounts the Monday M-STP-4 / r3 §2.4 HTTP surface:
 * - `POST /auth/step-up/start` — the only ceremony entry point; redeems a
 *   server-issued `startTicket` and derives `purpose` and `targetId` from it.
 * - `GET /auth/step-up/blank` — inert popup shell, no target of its own.
 * - `GET /auth/step-up/done` — the post-ceremony page.
 * - `POST /api/v1/reactivate` and `POST /api/v1/quarantine/recover` — phase 3,
 *   in the frozen order of the recovery contract.
 */
export function mountControlRoutes(app: Hono, options: ControlRoutesOptions): void {
  const clock = options.clock ?? systemClock;

  function generationConfirmed(): boolean {
    return options.isGenerationConfirmed === undefined || options.isGenerationConfirmed();
  }

  function barrierComplete(): boolean {
    return options.barrierComplete === undefined || options.barrierComplete();
  }

  /**
   * MAJOR-5: the AUTHORITY half of `recover-init` at the HTTP boundary.
   * Challenge issuance evaluated the full AUTHORITY (confirmed generation,
   * qualified clock, unexpired authority window, completed barrier); the
   * execution route re-checks the same terms after every await instead of
   * only the confirmed flag. Unspecified hooks pass, as before.
   */
  function authorityOk(): boolean {
    if (!generationConfirmed()) return false;
    if (!barrierComplete()) return false;
    if (options.clockQualified !== undefined && !options.clockQualified()) return false;
    if (options.authorityValid !== undefined && !options.authorityValid()) return false;
    const expiresAt = options.authorityExpiresAtMs?.();
    if (expiresAt !== undefined && expiresAt !== null && clock.now() >= expiresAt) return false;
    return true;
  }

  /**
   * BLOCKER-2 (M6, SAT-18): the second composition choke point. The recovery
   * route writes intents through `BrokerAudit` directly (not through the
   * broker gate), so it stamps the claimed (generation, boot) identity here —
   * the same fields the gate stamps — or nothing when unclaimed.
   */
  function identityStamp(): { readonly brokerGeneration: number; readonly bootId: string } | Record<string, never> {
    return options.brokerCaller?.() ?? {};
  }

  /**
   * r4 §2.4 phase 3, steps 1–2: exact `Origin`, owner session, then resolve the
   * challenge to its still-open owning connection. The op always comes from
   * the stored challenge, never from the request body.
   */
  async function resolveChallenge(
    request: Request,
    allowedOps: readonly RecoveryChallengeView['op'][],
  ): Promise<Response | RecoveryChallengeView> {
    if (request.headers.get('origin') !== options.origin) {
      options.audit.record('upgrade-refused');
      return new Response(null, { status: 403, headers: { 'Cache-Control': 'no-store' } });
    }
    const session = await options.verifyOwnerSession(request);
    if (!session) {
      options.audit.record('upgrade-refused');
      return new Response(null, { status: 401, headers: { 'Cache-Control': 'no-store' } });
    }
    let challengeId: string | undefined;
    try {
      const text = await request.text();
      if (text.trim().length > 0) {
        const parsed = JSON.parse(text) as Record<string, unknown>;
        if (typeof parsed.recoveryChallengeId === 'string' && parsed.recoveryChallengeId.length > 0) {
          challengeId = parsed.recoveryChallengeId;
        }
      }
    } catch {
      return jsonResponse({ ok: false, code: 'invalid-json' }, 400);
    }
    // MAJOR-5: the frozen contract has no 428 and no 403 — a request with no
    // challenge id and a spent/unknown/cancelled challenge both answer 409
    // `refused-state-changed`, so the polling client re-mints instead of
    // branching on codes outside the frozen table.
    if (!challengeId) return jsonResponse({ ok: false, code: 'refused-state-changed' }, 409);

    // The route only accepts the ops it owns: `reactivate` also covers
    // `resume-after-unclean`, `quarantine/recover` only covers `unquarantine`.
    const challenge = options.recovery.reserveRecoveryChallenge(challengeId);
    if (!challenge) {
      // MAJOR-5: a concurrent execution holds this challenge — answer 202
      // pending like the acquire path, not a frozen error. The challenge is untouched.
      if (options.recovery.isRecoveryChallengeContended(challengeId)) {
        return jsonResponse({ ok: false, code: 'step-up-pending', retryAfterMs: 2_000 }, 202);
      }
      return jsonResponse({ ok: false, code: 'refused-state-changed' }, 409);
    }
    if (
      challenge.siteSessionId !== session.siteSessionId ||
      challenge.userId !== session.userId ||
      !allowedOps.includes(challenge.op) ||
      !options.recovery.isConnectionLive(challenge.connectionId, challenge.siteSessionId)
    ) {
      options.recovery.releaseRecoveryChallenge(challengeId);
      return jsonResponse({ ok: false, code: 'refused-state-changed' }, 409);
    }
    return challenge;
  }

  /**
   * r4 §2.4 frozen recovery execution sequence: resolve → re-evaluate
   * `recover-init` (including the predecessor barrier) → reserve → consume
   * intent → consume proof (202 pending keeps the challenge) → recovery intent
   * → fence recheck → generation-conditional CAS → apply under the
   * asynchronous-completion rules. Recovery never attaches a grant.
   */
  async function handleRecovery(
    request: Request,
    kind: 'reactivate' | 'unquarantine',
  ): Promise<Response> {
    const resolved = await resolveChallenge(
      request,
      kind === 'reactivate' ? ['reactivate', 'resume-after-unclean'] : ['unquarantine'],
    );
    if (resolved instanceof Response) return resolved;
    const challenge = resolved;
    const op = challenge.op;
    // The proof keys off the connection, never a route-local label.
    const auditEvent = kind === 'reactivate' ? 'site-reactivate' : 'quarantine-recovered';
    const fail = (response: Response, outcome: 'consumed' | 'cancelled' | 'release') => {
      if (outcome === 'release') options.recovery.releaseRecoveryChallenge(challenge.recoveryChallengeId);
      else options.recovery.completeRecoveryChallenge(challenge.recoveryChallengeId, outcome);
      return response;
    };

    // Step 3: re-evaluate `recover-init` — AUTHORITY in full (confirmed
    // generation, qualified clock, unexpired authority window, completed
    // predecessor barrier), reachable database, no unpersisted restrictive
    // transition. Refuse BEFORE consuming the proof so a 503 leaves the
    // challenge pending for a retry.
    // MAJOR-5: every store/gate refusal maps onto the four frozen outcomes at
    // this boundary — no `audit-unavailable`, `invalid-state` or
    // `public-key-revoked` wire code ever leaves the route.
    if (
      !authorityOk() ||
      options.controlState.pendingRestrictive() ||
      !(await options.controlState.load()) ||
      !(await options.controlState.refresh())
    ) {
      return fail(jsonResponse({ ok: false, code: 'recovery-unavailable' }, 503), 'release');
    }

    // Step 4: the consumption intent is committed BEFORE the durable JTI
    // consumption; a pending check records only its own metadata.
    const consumeOpId = randomUUID();
    const stamp = identityStamp();
    const consumeAudited = await options.audit.recordDurable(
      'step-up-consume-intent',
      { opId: consumeOpId, phase: 'intent', connectionId: challenge.connectionId, ...stamp },
      { timeoutMs: options.auditTimeoutMs ?? 500 },
    );
    if (!consumeAudited) {
      options.audit.record('step-up-consume-outcome', 1, {
        opId: consumeOpId, phase: 'outcome', outcome: 'refused', reason: 'audit-unavailable', ...stamp,
      });
      return fail(jsonResponse({ ok: false, code: 'recovery-unavailable' }, 503), 'cancelled');
    }

    // Step 5: consume the exact matching proof. `targetId` and `purpose` come
    // from the stored challenge; the binding is the connection that asked.
    const stepUp = await options.stepUpGate.consumeStepUpProof({
      siteSessionId: challenge.siteSessionId,
      userId: challenge.userId,
      purpose: 'anomaly-step-up',
      targetId: challenge.targetId,
      binding: { kind: 'connection', value: challenge.connectionId },
      meshId: options.meshId,
      tenantId: options.tenantId,
    });
    if (!stepUp.ok) {
      // MAJOR-5: every gate refusal lands on the frozen table — 202 while no
      // proof exists, 503 on store outage, 409 for every definitive refusal.
      const mapped = mapStepUpRefusal(stepUp.reason);
      options.audit.record('step-up-consume-outcome', 1, {
        opId: consumeOpId, phase: 'outcome', outcome: 'refused',
        reason: mapped.code,
        ...stamp,
      });
      if (mapped.status === 202) {
        // Pending: the challenge is NOT consumed and stays retryable.
        options.recovery.releaseRecoveryChallenge(challenge.recoveryChallengeId);
        return jsonResponse({ ok: false, code: mapped.code, retryAfterMs: 2_000 }, mapped.status);
      }
      return fail(jsonResponse({ ok: false, code: mapped.code }, mapped.status), 'cancelled');
    }

    // MAJOR-4: the consumption succeeded — close the pre-consumption intent
    // with its own correlated outcome before writing the recovery intent.
    options.audit.record('step-up-consume-outcome', 1, {
      opId: consumeOpId, phase: 'outcome', outcome: 'applied', jti: stepUp.jti,
      connectionId: challenge.connectionId, ...stamp,
    });

    // Step 6: durable recovery-operation intent — required, never best effort.
    const opId = randomUUID();
    const audited = await options.audit.recordDurable(
      auditEvent,
      { opId, phase: 'intent', jti: stepUp.jti, ...stamp },
      { timeoutMs: options.auditTimeoutMs ?? 500 },
    );
    if (!audited) {
      return fail(jsonResponse({ ok: false, code: 'recovery-unavailable' }, 503), 'cancelled');
    }

    // Step 7: recheck every captured fence after the audit wait: AUTHORITY in
    // full, pending flags, plus the connection liveness and the
    // authorization fence captured at issuance. Either may have moved while
    // the proof was consumed.
    const fenceAtStep7 = options.recovery.authorizationFence();
    if (!authorityOk() || options.controlState.pendingRestrictive()) {
      options.audit.record(auditEvent, 1, { opId, phase: 'outcome', outcome: 'refused', reason: 'recovery-unavailable', ...stamp });
      return fail(jsonResponse({ ok: false, code: 'recovery-unavailable' }, 503), 'cancelled');
    }
    if (fenceAtStep7 !== challenge.authorizationFence ||
        !options.recovery.isConnectionLive(challenge.connectionId, challenge.siteSessionId)) {
      options.audit.record(auditEvent, 1, { opId, phase: 'outcome', outcome: 'refused', reason: 'refused-state-changed', ...stamp });
      return fail(jsonResponse({ ok: false, code: 'refused-state-changed' }, 409), 'cancelled');
    }
    const snap = options.controlState.snapshot();
    if (snap.stateGeneration !== challenge.stateGeneration) {
      options.audit.record(auditEvent, 1, { opId, phase: 'outcome', outcome: 'refused', reason: 'refused-state-changed', ...stamp });
      return fail(jsonResponse({ ok: false, code: 'refused-state-changed' }, 409), 'cancelled');
    }

    // Step 8: the generation-conditional CAS of §4.3.8. A kill, a quarantine
    // or any other transition in between makes this match no row: the proof is
    // spent and nothing is reinstated.
    const caller = options.brokerCaller?.();
    const result = await options.controlState.permit(
      op, challenge.stateGeneration, options.keyFingerprint, caller,
    );
    if (!result.ok) {
      const mapped = mapPermitRefusal(result.reason);
      options.audit.record(auditEvent, 1, { opId, phase: 'outcome', outcome: 'refused', reason: mapped.code, ...stamp });
      return fail(jsonResponse({ ok: false, code: mapped.code }, mapped.status), 'cancelled');
    }
    // Step 9: apply the outcome only under the asynchronous-completion rules:
    // the reservation, AUTHORITY, the fence, the connection and the state
    // must still be current. Recovery succeeded in the database while the
    // owner is told it was refused is the failure this recheck exists to
    // prevent — so a mismatch fences locally and persists `recovery_required`
    // (§4.3.8 rule 7) and republishes `conn.state` before the 409.
    const fenceAtStep9 = options.recovery.authorizationFence();
    const after = options.controlState.snapshot();
    if (after.stateGeneration !== result.stateGeneration || options.controlState.pendingRestrictive() ||
        fenceAtStep9 !== challenge.authorizationFence || !authorityOk() ||
        !options.recovery.isConnectionLive(challenge.connectionId, challenge.siteSessionId)) {
      try {
        await options.controlState.restrict('recovery_required', { reason: 'recovery-fence-moved' });
      } catch {
        // The 409 below already reports the fence loss; a failed re-restrict
        // leaves the pending flags to fence the data plane until retried.
      }
      options.recovery.refreshConnState();
      options.audit.record(auditEvent, 1, { opId, phase: 'outcome', outcome: 'refused', reason: 'refused-state-changed', ...stamp });
      return fail(jsonResponse({ ok: false, code: 'refused-state-changed' }, 409), 'cancelled');
    }
    options.recovery.completeRecoveryChallenge(challenge.recoveryChallengeId, 'consumed');
    options.audit.record(auditEvent, 1, {
      opId, phase: 'outcome', outcome: 'applied', jti: stepUp.jti, reason: op, ...stamp,
    });
    // MAJOR-5: the live tab republishes `conn.state` at once instead of
    // waiting for the socket reconnect.
    options.recovery.refreshConnState();
    // Success: `{ control, latches, stateGeneration }` — decimal string.
    const latches: string[] = [
      ...(after.killed ? ['killed'] : []),
      ...(after.quarantined ? ['quarantined'] : []),
      ...(after.recoveryRequired ? ['recovery-required'] : []),
    ];
    const control = after.killed ? 'killed' : after.quarantined ? 'quarantined' : after.recoveryRequired ? 'recovery-required' : 'active';
    return jsonResponse({
      ok: true,
      control,
      latches,
      stateGeneration: String(result.stateGeneration),
    }, 200);
  }

  app.get(stepUpBlankPath, async (context) => {
    // Inert: no ticket, no target. A ceremony starts from a live socket only,
    // and this page holds nothing a cross-site caller could exploit.
    const html = await loadPopupHtml(options.uiDistDir, 'blank', context);
    return htmlResponse(html, options.csp);
  });

  app.get(stepUpDonePath, async (context) => {
    const html = await loadPopupHtml(options.uiDistDir, 'done', context);
    return htmlResponse(html, options.csp);
  });

  app.post(stepUpStartPath, async (context) => {
    const request = context.req.raw;
    if (request.headers.get('origin') !== options.origin) return startRefused();
    // MINOR-1: the frozen start order also requires `Sec-Fetch-Site:
    // same-origin` when the fetch metadata is present.
    const fetchSite = request.headers.get('sec-fetch-site');
    if (fetchSite !== null && fetchSite !== 'same-origin') return startRefused();
    const session = await options.verifyOwnerSession(request);
    if (!session) return startRefused();
    // MINOR-1: re-evaluate the initiation half of the predicate before the
    // ticket burn — a ceremony never starts while the data plane is fenced,
    // a restrictive transition is unpersisted, or the pinned key is revoked.
    if (!authorityOk() || options.controlState.pendingRestrictive()) return startRefused();
    if (options.controlState.isKeyRevoked(options.keyFingerprint)) return startRefused();
    // Both a JSON body and the popup form POST are accepted; the ticket is the
    // only thing read, and the server derives everything else from it.
    let ticket: unknown;
    try {
      const type = request.headers.get('content-type') ?? '';
      if (type.includes('application/x-www-form-urlencoded')) {
        const form = await request.formData();
        ticket = form.get('startTicket') ?? undefined;
      } else {
        const text = await request.text();
        const parsed = text.trim().length > 0 ? (JSON.parse(text) as Record<string, unknown>) : {};
        ticket = parsed.startTicket;
      }
    } catch {
      return startRefused();
    }
    // Redeeming here only *validates and burns* the ticket; the server then
    // derives purpose/targetId and starts the ceremony through the adapter.
    const redeemed = options.recovery.redeemStartTicket(ticket);
    if (!redeemed.ok || !('intent' in redeemed)) return startRefused();
    // Start checks (d)–(f), after the ticket lookup and burn: the owning
    // connection must still be open on the same session, and a recovery
    // intent's captured stateGeneration must still be current.
    const intent = redeemed.intent;
    if (
      intent.siteSessionId !== session.siteSessionId ||
      intent.userId !== session.userId ||
      !options.recovery.isConnectionLive(intent.connectionId, intent.siteSessionId)
    ) {
      return startRefused();
    }
    if (intent.kind === 'recovery') {
      const snap = options.controlState.snapshot();
      if (snap.stateGeneration !== intent.stateGeneration) return startRefused();
      // MINOR-1: the targeted latch must still be set — an acquire ticket
      // redeemed after a kill burns a ceremony whose proof can never be
      // consumed, so a recovery ticket without its latch is wasted too.
      const targeted = intent.op === 'unquarantine'
        ? snap.quarantined
        : intent.op === 'resume-after-unclean'
          ? snap.recoveryRequired
          : snap.killed;
      if (!targeted) return startRefused();
    } else {
      // MINOR-1: an acquire ceremony never starts while any latch is set.
      const snap = options.controlState.snapshot();
      if (snap.killed || snap.quarantined || snap.recoveryRequired) return startRefused();
    }
    // The library's own Response (303 + step-up cookie); never a client value.
    return options.stepUpCeremony.beginStepUp(request, {
      purpose: redeemed.purpose,
      targetId: redeemed.targetId,
      returnTo: stepUpDonePath,
    });
  });

  // With `stepUpInitiation: 'programmatic'` the library route
  // `POST /auth/step-up` is disabled for every caller and content type.
  if (options.stepUpCeremony.initiation === 'programmatic' || stepUpInitiation === 'programmatic') {
    app.post('/auth/step-up', () =>
      jsonResponse({ ok: false, code: 'step_up_route_disabled' }, 404));
  }

  app.post(reactivatePath, (context) => handleRecovery(context.req.raw, 'reactivate'));
  app.post(quarantineRecoverPath, (context) => handleRecovery(context.req.raw, 'unquarantine'));
}
