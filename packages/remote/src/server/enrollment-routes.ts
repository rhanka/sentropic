import type { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import {
  createEnrolmentRouter as createRouter, parseCeremonyOpenRequest, parseCeremonyPollRequest,
  ENROLMENT_WIRE_ROUTES as paths, parseRefreshChallengeRequest, parseRefreshRequest, parseEnrolmentStatusRequest,
  ANOMALY_STEP_UP_PURPOSE as verify, anomalyStepUpTargetId, ENROL_REVOKE_PURPOSE as revoke,
  parseEnrolmentStatusOutcome,
  ENROL_APPROVE_PURPOSE as approve, ENROL_DENY_PURPOSE as deny,
} from '@sentropic/cluster-mesh/node-enrolment';
import type { BrowserSession } from '../broker/protocol.ts';
import type { LiveAuth } from '../auth/site-login-live.ts';
import { remoteMounts, type StepUpGatePort } from '../ports/remote.ts';
import { stepUpDonePath } from './control-routes.ts';
import type { Enrollment } from './enrollment-store.ts';
import type { SiteLoginAdapter } from './site-login-adapter.ts';

export const approvalPath = '/enrolment/approve';
const signed = remoteMounts.enrollment + '/ceremony/';
const validRef = /^[A-Za-z0-9_-]{1,128}$/u;

export function mountEnrollment(app: Hono, enrollment: Enrollment, publicOrigin: string,
  siteLogin: SiteLoginAdapter, auth: LiveAuth, gate: StepUpGatePort) {
  const { authority, serialized } = enrollment;
  const router = createRouter({ authority, publicOrigin });
  const json = (status: number, code: string) => Response.json({ code }, { status });
  const bounded = bodyLimit({ maxSize: 4096 });

  for (const path of [remoteMounts.enrollment + '/*', '/api/v1/enrollment/*']) {
    app.use(path, async (c, next) => {
      await next();
      c.header('Cache-Control', 'no-store');
    });
  }

  for (const path of [signed + 'open', signed + 'poll', paths.status, paths.refreshChallenge, paths.refresh]) {
    const maxSize = path === signed + 'open' ? 65536 : path === paths.refreshChallenge ? 1024 : 4096;
    app.post(path, bodyLimit({ maxSize }), async c => {
      const request = c.req.raw;
      if (request.headers.has('origin') || request.headers.has('cookie') || request.headers.has('authorization')) return json(400, 'browser-refused');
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
        if (!input || input.tenantId !== auth.handle.policy.tenantId || input.userId !== enrollment.ownerUserId ||
            input.workspaceScope !== 'personal' ||
            input.instances?.length || input.usages.length !== 1 || input.usages[0] !== 'sessions.observe') {
          return json(400, 'invalid-request');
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

  async function consume(owner: BrowserSession, assurance: { acr: string; amr: readonly string[] },
    purpose: typeof approve | typeof deny | typeof verify | typeof revoke, targetId: string) {
    const live = auth.handle.peekStepUpProof(owner.siteSessionId);
    if (!live || live.purpose !== purpose || live.targetId !== targetId) return json(403, 'step-up-required');
    const { tokenIssuedAt, ...proof } = live;
    if (!tokenIssuedAt || !Number.isSafeInteger(tokenIssuedAt)) return json(403, 'step-up-invalid');
    const grant = await gate.consumeStepUpProof({
      ...owner, purpose, targetId, binding: { kind: 'connection', value: targetId },
    });
    if (!grant.ok || grant.jti !== proof.jti.toLowerCase()) return json(403, 'step-up-refused');
    const registered = await authority.registerMintedStepUpProof({
      proof, assurance, issuedAt: new Date(tokenIssuedAt * 1000).toISOString(),
    });
    return registered.ok ? proof : json(403, registered.code);
  }

  const beginVerify = '/api/v1/enrollment/start-verify';
  const beginRevoke = '/api/v1/enrollment/start-revoke';
  for (const path of [paths.stepUpView, paths.stepUpConfirm, paths.revoke, beginVerify, beginRevoke]) {
    app.post(path, bounded, async c => {
      const request = c.req.raw;
      if (request.headers.get('origin') !== publicOrigin) return json(403, 'origin-refused');
      const owner = await siteLogin.verifyOwnerSession(request);
      const claims = owner && auth.claims.get(owner.siteSessionId);
      if (!owner || !claims) return json(401, 'session-required');
      const { userId, siteSessionId, acr, amr } = claims;
      const session = { userId, siteSessionId, assurance: { acr, amr } };
      const starting = path === beginVerify || path === beginRevoke;
      const body = starting ? await c.req.parseBody({ all: true }).catch(() => null)
        : await c.req.json().catch(() => null);
      const ref = body?.enrolmentRef;
      if (typeof ref !== 'string' || !validRef.test(ref) ||
          Object.keys(body).some(k => k !== 'enrolmentRef' && !(path === beginVerify && k === 'challengeId'))) {
        return json(400, 'invalid-request');
      }
      await enrollment.initialize();
      return enrollment.withOwnerRecord(ref, async () => {
        const purpose = path === paths.revoke || path === beginRevoke ? revoke : verify;
        let targetId = ref;
        if (purpose === verify) {
          const view = await authority.stepUpConfirmationView({ enrolmentRef: ref, session });
          if (!view.ok) return json(403, view.code);
          if (path === paths.stepUpView) return Response.json(view.value);
          if (starting && body.challengeId !== view.value.stepUpChallengeId) return json(409, 'challenge-changed');
          targetId = anomalyStepUpTargetId(ref, view.value.stepUpChallengeId);
        }
        if (starting) return auth.ceremony.beginStepUp(request, { purpose, targetId, returnTo: stepUpDonePath });
        const proof = await consume(owner, session.assurance, purpose, targetId);
        if (proof instanceof Response) return proof;
        const input = { enrolmentRef: ref, session, proof };
        const result = purpose === verify ? await authority.confirmAnomalyStepUp(input)
          : await authority.revokeRecord({ ...input, actorUserId: userId });
        if (!result.ok) {
          if (result.code === 'audit-unavailable') throw new Error('Enrollment audit unavailable');
          return json(403, result.code);
        }
        return Response.json('cleared' in result.value ? result.value : { revoked: true, enrolmentRef: ref });
      });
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
    if (action === 'workstations') return Response.json(await enrollment.ownerWorkstations());
    const form = await c.req.parseBody({ all: true }).catch(() => null);
    if (action === 'workspace') {
      if (!form || Object.values(form).some(v => typeof v !== 'string')) return json(400, 'invalid-form');
      const { enrolmentRef, requestId, localWorkspaceId, decision, workspaceId } = form as Record<string, string>;
      if (!validRef.test(enrolmentRef ?? '')) return json(400, 'invalid-ref');
      const source = await enrollment.ownerNode(enrolmentRef);
      if (!source) return json(403, 'workstation-required');
      const count = Object.keys(form).length;
      try {
        if (count === 1) return Response.json(await enrollment.workspaces.review(source, owner));
        if (!requestId || !localWorkspaceId || !(
          (decision === 'link' && count === 5 && workspaceId) ||
          ((decision === 'create' || decision === 'cancel') && count === 4)
        )) return json(400, 'invalid-decision');
        return Response.json(await enrollment.workspaces.decide(source, owner, { requestId, localWorkspaceId },
          decision === 'link' ? { decision, workspaceId } : { decision }));
      } catch {
        return json(409, 'workspace-unavailable');
      }
    }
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
        const { deviceName, fingerprint } = view.value;
        return Response.json({ deviceName, fingerprint, publicOrigin });
      }
      const purpose = action === 'approve' || action === 'start-approve' ? approve
        : action === 'deny' || action === 'start-deny' ? deny : undefined;
      if (!purpose) return json(400, 'invalid-action');
      if (purpose === approve && form?.service !== 'remote') return json(400, 'invalid-service');
      const targetId = ceremonyRef;
      if (action.startsWith('start-')) {
        return auth.ceremony.beginStepUp(request, { purpose, targetId, returnTo: stepUpDonePath });
      }
      const proof = await consume(owner, session.assurance, purpose, targetId);
      if (proof instanceof Response) return proof;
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
