// The one `/apps` HTTP enrolment module (WET-2.2 RM-E, §5.5): ceremony
// open/poll (non-browser, signed), browser approval behind exact-Origin +
// site-login session, the sole clause 25 HTTPS refresh surface, anomaly
// step-up confirmation, habit reset, revocation and first-login bootstrap.
// No route issues a session, cookie or bearer token (clause 7). Mounted by
// the app root as the single enabled `/apps` namespace module at `/`.
import { Hono } from 'hono';
import type { ClusterMeshHonoNamespaceModule } from '../hono/plugin.js';
import type { EnrolmentAuthority } from './authority.js';
import {
  ENROLMENT_APPROVAL_PAGE_PATH,
  ENROLMENT_WIRE_ROUTES,
  buildEnrolmentApprovalUrl,
  validateApprovalPagePath,
  validatePublicOrigin,
  type CeremonyOpenInput,
} from './wire.js';

/**
 * The authenticated site session the host adapter resolved. Identity only:
 * human status comes from the fresh step-up proof, never from a flag the host
 * hands over, and a non-`site-login` session kind is refused outright.
 */
export interface EnrolmentSiteSession {
  readonly userId: string;
  readonly siteSessionId: string;
  readonly via: string;
  /** Verified ID-token ACR; the authority refuses a session without it. */
  readonly acr?: string;
  /** Verified AMR list from the same ID token. */
  readonly amr?: readonly string[];
}

export interface EnrolmentHttpOptions {
  readonly authority: EnrolmentAuthority;
  readonly publicOrigin: string;
  readonly approvalPagePath?: string;
  readonly resolveSiteSession?: (
    request: Request,
  ) => EnrolmentSiteSession | null | Promise<EnrolmentSiteSession | null>;
  readonly resolvePeer?: (request: Request) => {
    readonly peerIp?: string;
    readonly xffHeader?: string | null;
  };
}

export const ENROLMENT_HTTP_ROUTES = [
  'POST /enrolment/v1/ceremony/open',
  'POST /enrolment/v1/ceremony/poll',
  'POST /enrolment/v1/status',
  'POST /enrolment/v1/ceremony/approve-view',
  'POST /enrolment/v1/ceremony/approve',
  'POST /enrolment/v1/ceremony/deny',
  'POST /enrolment/v1/refresh/challenge',
  'POST /enrolment/v1/refresh',
  'POST /enrolment/v1/step-up/view',
  'POST /enrolment/v1/step-up/confirm',
  'POST /enrolment/v1/habit/reset',
  'POST /enrolment/v1/revoke',
  'POST /enrolment/v1/bootstrap/first-login',
] as const;

type JsonRecord = Record<string, unknown>;

const statusForCode = (code: string): number => {
  if (code === 'audit-unavailable') return 503;
  if (code === 'ceremony_busy' || code === 'refresh-rate-limited' || code === 'refresh-busy' || code === 'node-quota-exceeded') return 429;
  if (code === 'ceremony-expired') return 410;
  if (code.endsWith('-not-found') || code === 'unknown-enrolment' || code === 'tenant-not-found') return 404;
  if (code === 'step-up-target-mismatch' || code.startsWith('owner-')) return 403;
  if (code.includes('bad-signature') || code === 'refresh-nonce-invalid' || code.startsWith('step-up-')) return 401;
  if (code.startsWith('enrolment-') || code.includes('refused') || code.includes('mismatch') || code === 'binding-mismatch') return 403;
  return 400;
};

export const createEnrolmentRouter = (options: EnrolmentHttpOptions): Hono => {
  const authority = options.authority;
  const approvalPagePath = validateApprovalPagePath(
    options.approvalPagePath ?? ENROLMENT_APPROVAL_PAGE_PATH,
  );
  validatePublicOrigin(options.publicOrigin);
  const router = new Hono();

  const jsonError = (status: number, code: string, extra: JsonRecord = {}): Response =>
    new Response(JSON.stringify({ code, ...extra }), {
      status,
      headers: { 'content-type': 'application/json' },
    });

  const nonBrowserViolation = (request: Request): boolean =>
    request.headers.has('cookie') || request.headers.has('origin');

  const readBody = async (
    request: Request,
    maxBytes: number,
  ): Promise<{ ok: true; body: JsonRecord } | { ok: false; response: Response; status: number }> => {
    const tooLarge = {
      ok: false as const,
      status: 413,
      response: new Response(JSON.stringify({ code: 'request-too-large' }), {
        status: 413,
        headers: { 'content-type': 'application/json' },
      }),
    };
    // Stream-limit before buffering (clause 23): a declared length
    // over the bound refuses without reading; otherwise bytes are
    // counted as they arrive and the stream is cancelled at the cap.
    const declared = Number(request.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) {
      await request.body?.cancel().catch(() => undefined);
      return tooLarge;
    }
    let text: string;
    if (request.body !== null) {
      const reader = request.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          return tooLarge;
        }
        chunks.push(value);
      }
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      text = new TextDecoder().decode(merged);
    } else {
      text = await request.text();
      if (new TextEncoder().encode(text).length > maxBytes) {
        return tooLarge;
      }
    }
    try {
      const parsed = JSON.parse(text || '{}') as JsonRecord;
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error('not-an-object');
      }
      return { ok: true, body: parsed };
    } catch {
      return {
        ok: false,
        status: 400,
        response: new Response(JSON.stringify({ code: 'invalid-json' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        }),
      };
    }
  };

  const peerNetwork = (request: Request) => {
    const peer = options.resolvePeer?.(request);
    return authority.coarseNetworkFor(peer?.peerIp, peer?.xffHeader ?? null);
  };

  const resolveSession = async (
    request: Request,
  ): Promise<{ ok: true; session: EnrolmentSiteSession } | { ok: false; status: number; code: string }> => {
    if (request.headers.get('origin') !== options.publicOrigin) {
      return { ok: false, status: 403, code: 'origin-refused' };
    }
    const session = options.resolveSiteSession
      ? await options.resolveSiteSession(request)
      : null;
    if (!session) {
      return { ok: false, status: 401, code: 'site-session-required' };
    }
    if (session.via !== 'site-login') {
      return { ok: false, status: 401, code: 'legacy-session-refused' };
    }
    // The host resolved a session; its verified assurance is the human
    // evidence. A session without it is refused here, before any read or act.
    const refusal = authority.humanSessionRefusal(sessionContext(session));
    if (refusal) {
      return { ok: false, status: 403, code: refusal };
    }
    return { ok: true, session };
  };

  function sessionContext(session: EnrolmentSiteSession) {
    return {
      userId: session.userId,
      siteSessionId: session.siteSessionId,
      ...(typeof session.acr === 'string'
        ? {
          assurance: {
            acr: session.acr,
            amr: Array.isArray(session.amr) ? [...session.amr] : [],
          },
        }
        : {}),
    };
  }

  const stringField = (body: JsonRecord, field: string): string => {
    const value = body[field];
    return typeof value === 'string' ? value : '';
  };

  // Clause 12 proofs are server-minted records keyed by jti. The body
  // carries only `proofJti`; a `proof` object in the body is never read.
  const mintedProofFor = async (body: JsonRecord) => {
    const proofJti = stringField(body, 'proofJti');
    return proofJti === '' ? null : authority.mintedStepUpProof(proofJti);
  };

  // Clause 26 wiring: starting the authority (startup LEAST rewrite, one
  // sweep pass, periodic sweeps) is a mutating initialization, so it belongs to
  // the host lifecycle and runs when this router is assembled — never as a side
  // effect of a request. Mutating routes wait for that same pass and fail
  // closed on 503 if it failed. The read-only status route is exempt: a status
  // probe must not rewrite, sweep or audit even when it is the very first
  // request the process serves.
  // Observe a rejection here so it surfaces on the routes that depend on the
  // pass (as 503) instead of as an unhandled rejection. The router never
  // captures the assembly promise itself: each mutating route awaits the
  // authority's current latch, so a failed pass is retried by the next
  // request instead of poisoning this router forever (review N9).
  authority.start().catch(() => undefined);
  router.use('*', async (c, next) => {
    if (c.req.path === ENROLMENT_WIRE_ROUTES.status) {
      return next();
    }
    try {
      await authority.start();
    } catch {
      return jsonError(503, 'enrolment-not-ready');
    }
    return next();
  });

  router.post('/enrolment/v1/ceremony/open', async (c) => {
    if (nonBrowserViolation(c.req.raw)) {
      return jsonError(400, 'non-browser-header-forbidden');
    }
    const read = await readBody(c.req.raw, 65_536);
    if (!read.ok) return read.response;
    const { sig: rawSig, ...rest } = read.body;
    const openInput = {
      ...rest,
      sig: typeof rawSig === 'string' ? rawSig : '',
    } as unknown as CeremonyOpenInput;
    const result = await authority.openCeremony(openInput, peerNetwork(c.req.raw));
    if (!result.ok) {
      return jsonError(statusForCode(result.code), result.code, { retryable: result.retryable ?? false });
    }
    return c.json({
      ...result.value,
      approvalUrl: buildEnrolmentApprovalUrl(
        options.publicOrigin, result.value.ceremonyRef, approvalPagePath,
      ),
    }, 200);
  });

  router.post('/enrolment/v1/ceremony/poll', async (c) => {
    if (nonBrowserViolation(c.req.raw)) {
      return jsonError(400, 'non-browser-header-forbidden');
    }
    const read = await readBody(c.req.raw, 4096);
    if (!read.ok) return read.response;
    const result = await authority.pollCeremony({
      ceremonyRef: stringField(read.body, 'ceremonyRef'),
      pollNonce: stringField(read.body, 'pollNonce'),
      sig: stringField(read.body, 'sig'),
    });
    return c.json(result, 200);
  });

  router.post('/enrolment/v1/status', async (c) => {
    if (nonBrowserViolation(c.req.raw)) {
      return jsonError(400, 'non-browser-header-forbidden');
    }
    if (!authority.noteStatusEnter()) {
      return jsonError(429, 'status-busy', { retryable: true, retryAfterSec: 1 });
    }
    try {
      const read = await readBody(c.req.raw, 4096);
      if (!read.ok) return read.response;
      const result = await authority.enrolmentStatus(read.body);
      return c.json(result, 200);
    } finally {
      authority.noteStatusExit();
    }
  });

  router.post('/enrolment/v1/ceremony/approve-view', async (c) => {
    const session = await resolveSession(c.req.raw);
    if (!session.ok) return jsonError(session.status, session.code);
    const read = await readBody(c.req.raw, 4096);
    if (!read.ok) return read.response;
    const result = await authority.ceremonyApprovalView({
      ceremonyRef: stringField(read.body, 'ceremonyRef'),
      code: stringField(read.body, 'code'),
      session: sessionContext(session.session),
    });
    if (!result.ok) return jsonError(statusForCode(result.code), result.code);
    return c.json(result.value, 200);
  });

  router.post('/enrolment/v1/ceremony/approve', async (c) => {
    const session = await resolveSession(c.req.raw);
    if (!session.ok) return jsonError(session.status, session.code);
    const read = await readBody(c.req.raw, 16_384);
    if (!read.ok) return read.response;
    const result = await authority.approveCeremony({
      ceremonyRef: stringField(read.body, 'ceremonyRef'),
      code: stringField(read.body, 'code'),
      session: sessionContext(session.session),
      proof: await mintedProofFor(read.body),
    });
    if (!result.ok) {
      return jsonError(statusForCode(result.code), result.code, { retryable: result.retryable ?? false });
    }
    return c.json({
      enrolmentRef: result.value.enrolment.enrolmentRef,
      status: result.value.enrolment.status,
      hardExpiresAt: authority.effectiveHard(result.value.enrolment),
      refreshExpiresAt: result.value.enrolment.refreshExpiresAt,
      reEnrolled: result.value.reEnrolled,
    }, 200);
  });

  router.post('/enrolment/v1/ceremony/deny', async (c) => {
    const session = await resolveSession(c.req.raw);
    if (!session.ok) return jsonError(session.status, session.code);
    const read = await readBody(c.req.raw, 4096);
    if (!read.ok) return read.response;
    const result = await authority.denyCeremony({
      ceremonyRef: stringField(read.body, 'ceremonyRef'),
      code: stringField(read.body, 'code'),
      session: sessionContext(session.session),
      proof: await mintedProofFor(read.body),
    });
    if (!result.ok) return jsonError(statusForCode(result.code), result.code);
    return c.json(result.value, 200);
  });

  router.post('/enrolment/v1/refresh/challenge', async (c) => {
    if (nonBrowserViolation(c.req.raw)) {
      return jsonError(400, 'non-browser-header-forbidden');
    }
    if (!authority.noteRefreshChallengeEnter()) {
      return jsonError(429, 'refresh-busy', { retryable: true, retryAfterSec: 1 });
    }
    try {
      const read = await readBody(c.req.raw, 1024);
      if (!read.ok) return read.response;
      const required = ['meshId', 'endpoint', 'tenantId', 'enrolmentRef', 'nodeId'] as const;
      if (!required.every((field) => typeof read.body[field] === 'string' && read.body[field] !== '')) {
        return jsonError(400, 'request-invalid');
      }
      const challenge = authority.issueRefreshChallenge({
        meshId: stringField(read.body, 'meshId'),
        endpoint: stringField(read.body, 'endpoint'),
        tenantId: stringField(read.body, 'tenantId'),
        enrolmentRef: stringField(read.body, 'enrolmentRef'),
        nodeId: stringField(read.body, 'nodeId'),
      });
      return c.json(challenge, 200);
    } finally {
      authority.noteRefreshChallengeExit();
    }
  });

  router.post('/enrolment/v1/refresh', async (c) => {
    if (nonBrowserViolation(c.req.raw)) {
      return jsonError(400, 'non-browser-header-forbidden');
    }
    const read = await readBody(c.req.raw, 4096);
    if (!read.ok) return read.response;
    const result = await authority.refresh(read.body as never, peerNetwork(c.req.raw));
    if (!result.ok) {
      return jsonError(statusForCode(result.code), result.code, {
        retryable: result.retryable ?? false,
        ...(result.retryAfterSec !== undefined ? { retryAfterSec: result.retryAfterSec } : {}),
      });
    }
    return c.json(result.value, 200);
  });

  router.post('/enrolment/v1/step-up/view', async (c) => {
    const session = await resolveSession(c.req.raw);
    if (!session.ok) return jsonError(session.status, session.code);
    const read = await readBody(c.req.raw, 4096);
    if (!read.ok) return read.response;
    const result = await authority.stepUpConfirmationView({
      enrolmentRef: stringField(read.body, 'enrolmentRef'),
      session: sessionContext(session.session),
    });
    if (!result.ok) return jsonError(statusForCode(result.code), result.code);
    return c.json(result.value, 200);
  });

  router.post('/enrolment/v1/step-up/confirm', async (c) => {
    const session = await resolveSession(c.req.raw);
    if (!session.ok) return jsonError(session.status, session.code);
    const read = await readBody(c.req.raw, 16_384);
    if (!read.ok) return read.response;
    const result = await authority.confirmAnomalyStepUp({
      enrolmentRef: stringField(read.body, 'enrolmentRef'),
      session: sessionContext(session.session),
      proof: await mintedProofFor(read.body),
      heldAction: typeof read.body.heldAction === 'string' ? read.body.heldAction : undefined,
    });
    if (!result.ok) return jsonError(statusForCode(result.code), result.code);
    return c.json(result.value, 200);
  });

  router.post('/enrolment/v1/habit/reset', async (c) => {
    const session = await resolveSession(c.req.raw);
    if (!session.ok) return jsonError(session.status, session.code);
    const read = await readBody(c.req.raw, 4096);
    if (!read.ok) return read.response;
    const result = await authority.resetHabits({
      enrolmentRef: stringField(read.body, 'enrolmentRef'),
      session: sessionContext(session.session),
    });
    if (!result.ok) return jsonError(statusForCode(result.code), result.code);
    return c.json(result.value, 200);
  });

  router.post('/enrolment/v1/revoke', async (c) => {
    const session = await resolveSession(c.req.raw);
    if (!session.ok) return jsonError(session.status, session.code);
    const read = await readBody(c.req.raw, 4096);
    if (!read.ok) return read.response;
    const enrolmentRef = stringField(read.body, 'enrolmentRef');
    const instanceId = typeof read.body.instanceId === 'string' ? read.body.instanceId : undefined;
    // Clauses 13-16: the body names the capacity acted in; the
    // authority verifies it from tenant membership and workspace
    // ownership, so a claimed role alone grants nothing.
    const rawRole = read.body.actorRole;
    const actorRole = rawRole === 'tenant-admin' || rawRole === 'org-admin' || rawRole === 'workspace-admin'
      ? rawRole
      : undefined;
    const actorWorkspaceId = typeof read.body.actorWorkspaceId === 'string'
      ? read.body.actorWorkspaceId
      : undefined;
    if (instanceId !== undefined) {
      const result = await authority.revokeInstance({
        enrolmentRef, instanceId, actorUserId: session.session.userId, actorRole, actorWorkspaceId,
        session: sessionContext(session.session),
        proof: await mintedProofFor(read.body),
      });
      if (!result.ok) return jsonError(statusForCode(result.code), result.code);
      return c.json(result.value, 200);
    }
    const result = await authority.revokeRecord({
      enrolmentRef, actorUserId: session.session.userId, actorRole, actorWorkspaceId,
      session: sessionContext(session.session),
      proof: await mintedProofFor(read.body),
    });
    if (!result.ok) return jsonError(statusForCode(result.code), result.code);
    return c.json({ revoked: true, enrolmentRef }, 200);
  });

  router.post('/enrolment/v1/bootstrap/first-login', async (c) => {
    const session = await resolveSession(c.req.raw);
    if (!session.ok) return jsonError(session.status, session.code);
    const read = await readBody(c.req.raw, 4096);
    if (!read.ok) return read.response;
    const result = await authority.bootstrapFirstLogin({
      tenantId: stringField(read.body, 'tenantId'),
      subjectUserId: session.session.userId,
    });
    if (!result.ok) return jsonError(statusForCode(result.code), result.code);
    return c.json(result.value, 200);
  });

  router.notFound((c) => c.json({ code: 'not-found' }, 404));
  return router;
};

/** The single enabled `/apps` namespace module carrying the enrolment routes. */
export const createEnrolmentNamespaceModule = (
  options: EnrolmentHttpOptions & { readonly enabled?: boolean },
): ClusterMeshHonoNamespaceModule => ({
  namespace: '/apps',
  enabled: options.enabled ?? true,
  createRouter: () => createEnrolmentRouter(options),
});
