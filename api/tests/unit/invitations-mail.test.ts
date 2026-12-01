import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/config/env', () => ({
  env: {
    SCW_TEM_API_BASE_URL: 'https://api.scaleway.com',
    SCW_TEM_REGION: 'fr-par',
    SCW_TEM_PROJECT_ID: 'project-123',
    SCW_TEM_SECRET_KEY: 'secret-token',
    SCW_TEM_FROM_EMAIL: 'no-reply@sent-tech.ca',
    SCW_TEM_FROM_NAME: 'Sentropic',
  },
}));

import { sendCmDeferredMail } from '../../src/services/identity/cm-auth-mail';

const okTem = () =>
  vi.spyOn(globalThis, 'fetch').mockImplementation(() =>
    Promise.resolve(
      new Response(JSON.stringify({ emails: [{ message_id: 'm1' }] }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      }),
    ),
  );

const lastPayload = (fetchMock: ReturnType<typeof vi.spyOn>) => {
  const calls = fetchMock.mock.calls;
  return JSON.parse(String((calls[calls.length - 1][1] as { body: unknown }).body));
};

describe('A6 invite mail formats without leaking data', () => {
  afterEach(() => vi.restoreAllMocks());

  it('RED: invitation mail is English with escaped content', async () => {
    const fetchMock = okTem();
    await sendCmDeferredMail({
      kind: 'invitation',
      email: 'cedric@example.com',
      target: 'Atelier <script>',
      role: 'viewer',
      expiresAt: '2026-12-03T00:00:00.000Z',
      url: 'https://auth.sent-tech.ca/invitations/abc#proof123',
    });
    const body = lastPayload(fetchMock);
    expect(body.subject).toBe('Your Sentropic invitation');
    expect(body.text).toContain('You have been invited');
    expect(body.html).not.toContain('<script>');
    expect(body.html).toContain('&lt;script&gt;');
  });

  it('RED: approval and resume mails are English', async () => {
    const fetchMock = okTem();
    await sendCmDeferredMail({
      kind: 'invite_approval_needed',
      email: 'admin@example.com',
      scope: 'tenant',
      subject: 'sub-1',
      tenantId: 'tenant-1',
      heldUntil: '2026-12-07T00:00:00.000Z',
      url: 'https://sentropic.sent-tech.ca/settings/memberships',
    });
    expect(lastPayload(fetchMock).subject).toBe('Sentropic approval requested');
    await sendCmDeferredMail({
      kind: 'invite_resume',
      email: 'cedric@example.com',
      stage: 'Access ready',
      url: 'https://auth.sent-tech.ca/invitations/abc',
    });
    expect(lastPayload(fetchMock).subject).toBe('Continue your Sentropic invitation');
  });

  it('existing French templates stay French', async () => {
    const fetchMock = okTem();
    await sendCmDeferredMail({ kind: 'code', email: 'cedric@example.com', code: '123456', expiresAt: '2026-11-30T01:00:00.000Z' });
    expect(lastPayload(fetchMock).subject).toBe('Votre code de vérification Sentropic');
  });
});
