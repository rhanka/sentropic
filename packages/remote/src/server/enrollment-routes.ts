import type { Hono } from 'hono';
import { verifyWithJwks } from 'hono/jwt';
import { bodyLimit } from 'hono/body-limit';
import {
  createEnrolmentRouter as createRouter, parseCeremonyOpenRequest, parseCeremonyPollRequest,
  ENROLMENT_WIRE_ROUTES as paths, parseRefreshChallengeRequest, parseRefreshRequest, parseEnrolmentStatusRequest,
  parseEnrolmentStatusOutcome,
  ENROL_APPROVE_PURPOSE as approve, ENROL_DENY_PURPOSE as deny,
} from '@sentropic/cluster-mesh/node-enrolment';
import type { LiveAuth } from '../auth/site-login-live.ts';
import { clientProfilePath, siteConnection, siteConnectionPath, type WorkstationRegistration } from '../config/client-profile.ts';
import type { RemoteConfig } from '../config/startup.ts';
import { remoteMounts, type StepUpGatePort } from '../ports/remote.ts';
import { stepUpDonePath } from './control-routes.ts';
import type { Enrollment } from './enrollment-store.ts';
import type { SiteLoginAdapter } from './site-login-adapter.ts';

export const approvalPath = '/enrolment/approve';
const signed = remoteMounts.enrollment + '/ceremony/';
const validRef = /^[A-Za-z0-9_-]{1,128}$/u;

const requiredUsages = ['sessions.observe', 'sessions.operate'] as const;
const hasRequiredUsages = (usages: readonly string[]) =>
  usages.length === requiredUsages.length && requiredUsages.every(u => usages.includes(u));

type WorkstationSignIn = 'verified' | 'refused' | 'issuer-unavailable';

/** The workstation registration is the public OAuth client configured for this site. */
function workstationSignIn(registration?: WorkstationRegistration) {
  if (!registration) return async (): Promise<WorkstationSignIn> => 'refused';
  const { issuer, audience, clientId } = registration;
  const jwksUrl = issuer.replace(/\/+$/u, '') + '/.well-known/jwks.json';
  return async (authorization: string, subject: string): Promise<WorkstationSignIn> => {
    const token = /^Bearer ([^\s]+)$/i.exec(authorization)?.[1];
    if (!token) return 'refused';
    let keys: Parameters<typeof verifyWithJwks>[1]['keys'];
    try {
      const response = await fetch(jwksUrl, { redirect: 'error', signal: AbortSignal.timeout(5_000) });
      if (!response.ok) return 'issuer-unavailable';
      ({ keys } = await response.json());
      if (!Array.isArray(keys)) return 'issuer-unavailable';
    } catch {
      return 'issuer-unavailable';
    }
    try {
      const claims = await verifyWithJwks(token, { keys, verification: { iss: issuer, aud: audience }, allowedAlgorithms: ['EdDSA'] });
      const verified = typeof claims.exp === 'number' && claims.sub === subject && claims.client_id === clientId &&
        claims.cnf === undefined;
      return verified ? 'verified' : 'refused';
    } catch {
      return 'refused';
    }
  };
}

export function mountEnrollment(app: Hono, enrollment: Enrollment, publicOrigin: string,
  siteLogin: SiteLoginAdapter, auth: LiveAuth, gate: StepUpGatePort, workstation?: WorkstationRegistration,
  profile: RemoteConfig['profile'] = 'production') {
  const { authority, serialized } = enrollment;
  const router = createRouter({ authority, publicOrigin });
  const json = (status: number, code: string) => Response.json({ code }, { status });
  const bounded = bodyLimit({ maxSize: 4096 });
  const verifyWorkstationSignIn = workstationSignIn(workstation);

  for (const path of [remoteMounts.enrollment + '/*', '/api/v1/enrollment/*']) {
    app.use(path, async (c, next) => {
      await next();
      c.header('Cache-Control', 'no-store');
    });
  }

  app.get(clientProfilePath, () => {
    if (!workstation) return json(404, 'profile-unavailable');
    return new Response(workstation.profile(), {
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      },
    });
  });

  app.get(siteConnectionPath, async c => {
    const owner = await siteLogin.verifyOwnerSession(c.req.raw);
    if (!owner || !auth.claims.get(owner.siteSessionId)) return json(401, 'session-required');
    return Response.json(siteConnection({
      endpoint: authority.binding.endpoint,
      meshId: authority.binding.meshId,
      tenantId: owner.tenantId,
      // The pinned node enrolment only exists on the qualification profile;
      // on production/enterprise its reference cannot connect a workstation.
      ...(profile === 'qualification' ? { enrolmentRef: enrollment.enrolmentRef } : {}),
    }));
  });

  for (const path of [signed + 'open', signed + 'poll', paths.status, paths.refreshChallenge, paths.refresh]) {
    const maxSize = path === signed + 'open' ? 65536 : path === paths.refreshChallenge ? 1024 : 4096;
    app.post(path, bodyLimit({ maxSize }), async c => {
      const request = c.req.raw;
      const bearer = request.headers.get('authorization');
      if (request.headers.has('origin') || request.headers.has('cookie') || (bearer !== null && path !== paths.ceremonyOpen)) {
        return json(400, 'browser-refused');
      }
      const body = await c.req.json().catch(() => null);
      const forward = async () => router.fetch(new Request(request.url, {
        method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' },
      }));
      if (path === paths.status) {
        const input = parseEnrolmentStatusRequest(body);
        if (!input || input.tenantId !== auth.handle.policy.tenantId) {
          return Response.json({ status: 'unknown', serverTime: authority.nowIso() });
        }
        await enrollment.initialize();
        const reply = await forward();
        if (!reply.ok) return reply;
        const result = parseEnrolmentStatusOutcome(await reply.json());
        if (!result) return json(503, 'status-unavailable');
        if (result.status === 'active' && !result.stepUpRequired &&
            !await enrollment.lookup(input.nodeId, input.enrolmentRef)) {
          return Response.json({ status: 'unknown', serverTime: result.serverTime });
        }
        return Response.json(result);
      }
      if (path === paths.refreshChallenge || path === paths.refresh) {
        const input = path === paths.refresh ? parseRefreshRequest(body) : parseRefreshChallengeRequest(body);
        if (!input || input.tenantId !== auth.handle.policy.tenantId ||
            input.meshId !== authority.binding.meshId || input.endpoint !== authority.binding.endpoint) {
          return json(400, 'invalid-request');
        }
        await enrollment.initialize();
        if (path === paths.refreshChallenge) return forward();
        return enrollment.withRenewableKey(input.nodeId, input.enrolmentRef, forward);
      }
      if (path === signed + 'open') {
        const input = parseCeremonyOpenRequest(body);
        if (!input || input.tenantId !== auth.handle.policy.tenantId ||
            input.workspaceScope !== 'personal' ||
            input.instances?.length || !hasRequiredUsages(input.usages)) {
          return json(400, 'invalid-request');
        }
        // The command signs in again after this answer, so that another account can be chosen.
        if (workstation && (bearer === null || input.userId !== enrollment.ownerUserId)) {
          return json(401, 'workstation-sign-in-refused');
        }
        if (input.userId !== enrollment.ownerUserId) return json(400, 'invalid-request');
        if (bearer !== null) {
          const signIn = await verifyWorkstationSignIn(bearer, input.userId);
          if (signIn === 'issuer-unavailable') return json(503, signIn);
          if (signIn !== 'verified') return json(401, 'workstation-sign-in-refused');
        }
        await enrollment.initialize();
        return forward();
      }
      if (!parseCeremonyPollRequest(body) || !validRef.test(body.ceremonyRef)) {
        return Response.json({ status: 'unknown' });
      }
      await enrollment.initialize();
      return serialized(body.ceremonyRef, forward);
    });
  }

  app.post('/api/v1/enrollment/:action', bounded, async c => {
    const request = c.req.raw;
    if (request.headers.get('origin') !== publicOrigin) return json(403, 'origin-refused');
    const owner = await siteLogin.verifyOwnerSession(request);
    const claims = owner && auth.claims.get(owner.siteSessionId);
    if (!owner || !claims) return json(401, 'session-required');
    const { userId, siteSessionId, acr, amr } = claims;
    const session = { userId, siteSessionId, assurance: { acr, amr } };
    const action = c.req.param('action');
    const form = await c.req.parseBody({ all: true }).catch(() => null);
    const ceremonyRef = form?.ceremonyRef;
    const code = form?.code;
    if (typeof ceremonyRef !== 'string' || !validRef.test(ceremonyRef) || typeof code !== 'string') {
      return json(400, 'invalid-request');
    }
    await enrollment.initialize();
    return serialized(ceremonyRef, async tx => {
      const input = { ceremonyRef, code, session };
      const view = await authority.ceremonyApprovalView(input);
      if (!view.ok) return json(['ceremony-expired', 'ceremony-not-found'].includes(view.code) ? 410 : 403, view.code);
      const { meshId, tenantId } = owner;
      if (meshId !== view.value.meshId || tenantId !== view.value.tenantId) {
        return json(403, 'scope-mismatch');
      }
      if (action === 'view') {
        const { deviceName, fingerprint, usages } = view.value;
        return Response.json({ deviceName, fingerprint, usages, publicOrigin });
      }
      const purpose = action === 'approve' || action === 'start-approve' ? approve
        : action === 'deny' || action === 'start-deny' ? deny : undefined;
      if (!purpose) return json(400, 'invalid-action');
      if (purpose === approve && form?.service !== 'remote') return json(400, 'invalid-service');
      const targetId = ceremonyRef;
      if (action.startsWith('start-')) {
        return auth.ceremony.beginStepUp(request, { purpose, targetId, returnTo: stepUpDonePath });
      }
      const live = auth.handle.peekStepUpProof(siteSessionId);
      if (!live || live.purpose !== purpose || live.targetId !== targetId) return json(403, 'step-up-required');
      const { tokenIssuedAt, ...proof } = live;
      if (!tokenIssuedAt || !Number.isSafeInteger(tokenIssuedAt)) return json(403, 'step-up-invalid');
      const grant = await gate.consumeStepUpProof({
        ...owner, meshId, tenantId,
        purpose, targetId, binding: { kind: 'connection', value: ceremonyRef },
      });
      if (!grant.ok || grant.jti !== proof.jti.toLowerCase()) return json(403, 'step-up-refused');
      const registered = await authority.registerMintedStepUpProof({
        proof, assurance: session.assurance, issuedAt: new Date(tokenIssuedAt * 1000).toISOString(),
      });
      if (!registered.ok) return json(403, registered.code);
      const result = purpose === approve
        ? await authority.approveCeremony({ ...input, proof })
        : await authority.denyCeremony({ ...input, proof });
      if (!result.ok) {
        // The outer transaction must roll back even if the authority caught an audit error.
        if (result.code === 'audit-unavailable') throw new Error('Enrollment audit unavailable');
        return json(403, result.code);
      }
      if ('enrolment' in result.value) await enrollment.acceptRemote(tx, result.value.enrolment.enrolmentRef);
      return Response.json({ status: purpose === approve ? 'approved' : 'denied' });
    });
  });
}
