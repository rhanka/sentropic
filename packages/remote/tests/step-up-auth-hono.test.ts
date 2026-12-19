import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  PASSKEY_FRESH_ACR,
  isAllowedStepUpReturnPath,
  resolvePolicy,
  sanitizeReturnTo,
  verifyExactOrigin,
  type BeginStepUpInput,
  type SiteLoginHandle,
  type SiteLoginPolicy,
  type StepUpBinding,
  type StepUpInitiation,
  type StepUpPurpose,
} from '@sentropic/auth-hono/site-login';

// The 0.19.0 pin: the only `acr` accepted at login and at step-up, compared by
// strict string equality (`payload['acr'] !== policy.requiredAcr` in the
// published router). The bare word `passkey-fresh` is a prose nickname and is
// refused, as is any case variation. `isPasskeyFreshAcr` has no published
// equivalent in 0.19.0: callers compare with `===` directly.
function isAcceptedAcr(value: unknown): boolean {
  return value === PASSKEY_FRESH_ACR;
}

test('should pin the exact published PASSKEY_FRESH_ACR wire value and compare it by strict equality', () => {
  assert.equal(PASSKEY_FRESH_ACR, 'urn:sentropic:loa:passkey-fresh');
  assert.equal(isAcceptedAcr('urn:sentropic:loa:passkey-fresh'), true);
  // SAT-03: the bare word is a prose nickname — never sent, stored or compared.
  assert.equal(isAcceptedAcr('passkey-fresh'), false);
  assert.equal(isAcceptedAcr('URN:SENTROPIC:LOA:PASSKEY-FRESH'), false);
  assert.equal(isAcceptedAcr(undefined), false);
  assert.equal(isAcceptedAcr(null), false);
});

test('should carry server-derived step-up input through the published types and the real policy guards', () => {
  // `purpose` is the published StepUpPurpose union: server-derived, never
  // accepted from a client. `site-login` is deliberately absent from it. The
  // switch below is exhaustive on purpose: adding or removing a union member
  // breaks this file at typecheck time (this file is in the `tsc --noEmit` gate).
  const purposeLabel = (purpose: StepUpPurpose): string => {
    switch (purpose) {
      case 'operate-acquire': return 'acquire';
      case 'enrol-revoke': return 'revoke';
      case 'enrol-deny': return 'deny';
      case 'enrol-approve': return 'approve';
      case 'anomaly-step-up': return 'anomaly';
    }
  };
  assert.equal(purposeLabel('operate-acquire'), 'acquire');
  assert.equal(purposeLabel('enrol-revoke'), 'revoke');
  assert.equal(purposeLabel('enrol-deny'), 'deny');
  assert.equal(purposeLabel('enrol-approve'), 'approve');
  assert.equal(purposeLabel('anomaly-step-up'), 'anomaly');

  // Both initiation modes and both binding kinds are part of the 0.19.0 contract:
  // narrowing either union breaks the annotations below at typecheck time.
  const initiation: StepUpInitiation = 'programmatic';
  const routeInitiation: StepUpInitiation = 'route';
  assert.notEqual(initiation, routeInitiation);
  const binding: StepUpBinding = {
    kind: 'connection',
    value: 'conn_AAAAAAAAAAAAAAAAAAAAAA',
  };
  const popBinding: StepUpBinding = { kind: 'pop-jkt', value: 'thumbprint' };
  assert.notEqual(binding.kind, popBinding.kind);

  const input: BeginStepUpInput = {
    purpose: 'operate-acquire',
    targetId: 'remote-preprod:conn_AAAAAAAAAAAAAAAAAAAAAA:ch_AAAAAAAAAAAAAAAAAAA',
    returnTo: '/auth/step-up/done',
  };
  // The frozen done path survives the published return-path guards unchanged.
  assert.equal(sanitizeReturnTo(input.returnTo), '/auth/step-up/done');
  assert.equal(isAllowedStepUpReturnPath(input.returnTo, ['/auth/step-up/done']), true);
  assert.equal(isAllowedStepUpReturnPath('https://evil.example/', ['/auth/step-up/done']), false);

  // The real policy resolver pins the 0.19.0 behavior this app relies on: the exact
  // ACR wire value compared by strict equality, and the passed-through `programmatic`
  // initiation. A drift in defaults fails here at runtime.
  const policy: SiteLoginPolicy = {
    site: 'remote',
    publicOrigin: 'https://remote.example',
    meshId: 'mesh-1',
    tenantId: 'tenant-1',
    issuer: 'https://id.example',
    clientId: 'client-1',
    clientSecret: 'secret-1',
    redirectUri: 'https://remote.example/auth/callback',
    cookieName: '__Host-remote',
    sessionKey: new Uint8Array(32),
    requireAllowlist: false,
    stepUpInitiation: initiation,
  };
  const resolved = resolvePolicy(policy);
  assert.equal(resolved.requiredAcr, PASSKEY_FRESH_ACR);
  assert.equal(resolved.stepUpInitiation, 'programmatic');

  // The real exact-origin guard: byte-for-byte match only, `null` and missing fail closed.
  const requestWithOrigin = (origin: string | null): Request =>
    new Request('https://remote.example/auth/step-up', {
      headers: origin === null ? {} : { origin },
    });
  assert.equal(verifyExactOrigin(requestWithOrigin('https://remote.example'), 'https://remote.example'), true);
  assert.equal(verifyExactOrigin(requestWithOrigin('https://evil.example'), 'https://remote.example'), false);
  assert.equal(verifyExactOrigin(requestWithOrigin(null), 'https://remote.example'), false);

  // Both server calls live on SiteLoginHandle (built by `createSiteLogin` in
  // the owning server lane), never in the browser bundle: `beginStepUp` keeps
  // the route's checks and answers 303 + `__Host-<site>_stepup`, while under
  // `stepUpInitiation: 'programmatic'` the `POST <mount>/step-up` route itself
  // answers `404 { code: 'step_up_route_disabled' }` for every caller and every
  // content type. `revokeStepUpAuthorizations` is synchronous in 0.19.0. The
  // annotations below fail at typecheck time if those signatures drift.
  const beginStepUp: SiteLoginHandle['beginStepUp'] = async (
    _request: Request,
    _input: BeginStepUpInput,
  ): Promise<Response> => new Response(null, { status: 303 });
  const revoke: SiteLoginHandle['revokeStepUpAuthorizations'] = (
    _siteSessionId: string,
    _binding?: StepUpBinding,
  ): void => {};
  assert.equal(typeof beginStepUp, 'function');
  assert.equal(typeof revoke, 'function');
});
