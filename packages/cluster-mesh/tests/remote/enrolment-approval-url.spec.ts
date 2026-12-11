// RM-E2 approval URL: ceremony/open returns a browser approval URL bound
// only to ceremonyRef (never the ceremony code or poll nonce), built from
// the configured site origin and a same-origin page path.
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import {
  BINDING, CLIENT_META, USER_ID, makeAuthority, makeKey, type AuthorityFixture, type TestKey,
} from './enrolment-testkit.js';
import { createEnrolmentRouter, signEnrolmentPayload } from '../../src/node-enrolment/index.js';
import {
  ENROLMENT_APPROVAL_PAGE_PATH, ENROLMENT_APPROVAL_URL_TEMPLATE, buildEnrolmentApprovalUrl,
} from '../../src/node-enrolment/wire.js';

const ORIGIN = 'https://remote.sent-tech.ca';

const signedOpenBody = (fixture: AuthorityFixture, key: TestKey) => {
  const core = {
    meshId: BINDING.meshId, endpoint: BINDING.endpoint, tenantId: 'sentropic',
    userId: USER_ID, nodeId: 'node-url', publicKey: key.publicKey, deviceName: 'url-laptop',
    clientMeta: CLIENT_META, usages: ['sessions.observe', 'sessions.operate'],
    workspaceScope: 'personal', instances: [],
  };
  return { ...core, sig: signEnrolmentPayload(key.privateKey, fixture.authority.ceremonyOpenPayload(core as never)) };
};

const mountApp = (fixture: AuthorityFixture, approvalPagePath?: string) => {
  const app = new Hono();
  app.route('/', createEnrolmentRouter({
    authority: fixture.authority, publicOrigin: ORIGIN, approvalPagePath,
  }));
  return app;
};

const openViaHttp = async (app: Hono, fixture: AuthorityFixture, key: TestKey) => {
  const response = await app.request('/enrolment/v1/ceremony/open', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(signedOpenBody(fixture, key)),
  });
  expect(response.status).toBe(200);
  return response.json() as Promise<Record<string, string>>;
};

describe('RM-E2 approval URL', () => {
  it('builds the templated URL from the configured origin without secrets', () => {
    expect(ENROLMENT_APPROVAL_PAGE_PATH).toBe('/enrolment/approve');
    expect(ENROLMENT_APPROVAL_URL_TEMPLATE).toBe('/enrolment/approve?ceremonyRef={ceremonyRef}');
    expect(buildEnrolmentApprovalUrl(ORIGIN, 'cerem_abc')).toBe(
      'https://remote.sent-tech.ca/enrolment/approve?ceremonyRef=cerem_abc',
    );
    expect(buildEnrolmentApprovalUrl(`${ORIGIN}/`, 'cerem_abc')).toBe(
      'https://remote.sent-tech.ca/enrolment/approve?ceremonyRef=cerem_abc',
    );
    expect(buildEnrolmentApprovalUrl(ORIGIN, 'a/b?c')).toBe(
      'https://remote.sent-tech.ca/enrolment/approve?ceremonyRef=a%2Fb%3Fc',
    );
  });

  it('returns approvalUrl from ceremony/open bound only to ceremonyRef', async () => {
    const fixture = await makeAuthority();
    try {
      const app = mountApp(fixture);
      const opened = await openViaHttp(app, fixture, makeKey());
      expect(opened.approvalUrl).toBe(`${ORIGIN}/enrolment/approve?ceremonyRef=${opened.ceremonyRef}`);
      expect(opened.approvalUrl).not.toContain(opened.code);
      expect(opened.approvalUrl).not.toContain(opened.pollNonce);
    } finally {
      fixture.close();
    }
  });

  it('honours a configured same-origin page path and refuses absolute paths', async () => {
    const fixture = await makeAuthority();
    try {
      const app = mountApp(fixture, '/remote/enrol');
      const opened = await openViaHttp(app, fixture, makeKey());
      expect(opened.approvalUrl).toBe(`${ORIGIN}/remote/enrol?ceremonyRef=${opened.ceremonyRef}`);
      expect(() => mountApp(fixture, 'https://evil.example/enrol')).toThrow('approval-page-path-invalid');
      expect(() => mountApp(fixture, '//evil.example/enrol')).toThrow('approval-page-path-invalid');
    } finally {
      fixture.close();
    }
  });

  it('refuses a page path that would smuggle the ceremony out of the query', () => {
    // A fragment, a query, a backslash or a dot segment would move or hide
    // `ceremonyRef`, so the configured page must stay a plain pathname.
    for (const pagePath of ['/enrol#fragment', '/enrol?x=1', '/enrol\\..\\evil', '/enrol/../evil', './enrol', 'enrol']) {
      expect(() => buildEnrolmentApprovalUrl(ORIGIN, 'cerem_abc', pagePath), pagePath)
        .toThrow('approval-page-path-invalid');
    }
    expect(() => buildEnrolmentApprovalUrl(`${ORIGIN}/nested`, 'cerem_abc')).toThrow('approval-origin-invalid');
    expect(() => buildEnrolmentApprovalUrl('javascript:alert(1)', 'cerem_abc')).toThrow('approval-origin-invalid');
    expect(() => buildEnrolmentApprovalUrl('https://user:pw@remote.sent-tech.ca', 'cerem_abc'))
      .toThrow('approval-origin-invalid');
  });

  it('carries exactly one ceremonyRef and never the code or poll nonce', () => {
    const url = new URL(buildEnrolmentApprovalUrl(ORIGIN, 'cerem_abc'));
    expect(url.searchParams.getAll('ceremonyRef')).toEqual(['cerem_abc']);
    expect([...url.searchParams.keys()]).toEqual(['ceremonyRef']);
    expect(url.origin).toBe(ORIGIN);
    expect(url.pathname).toBe(ENROLMENT_APPROVAL_PAGE_PATH);
    expect(url.hash).toBe('');
    // A hostile reference cannot add a second parameter or a fragment.
    const injected = new URL(buildEnrolmentApprovalUrl(ORIGIN, 'a&ceremonyRef=b#frag'));
    expect(injected.searchParams.getAll('ceremonyRef')).toEqual(['a&ceremonyRef=b#frag']);
    expect(injected.hash).toBe('');
  });
});
