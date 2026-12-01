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

import { sendInviteMail } from '../../src/services/identity/cm-invite-mail';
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
const input = {
  to: 'cedric@example.com',
  inviterAddress: 'owner@example.com',
  entryUrl: 'https://pages.sent-tech.ca/invitations/0196a2f0-0000-7000-8000-0000000000a1',
  expiresAtMs: Date.parse('2026-12-03T00:00:00.000Z'),
};

describe('N6 single standard invitation mail', () => {
  afterEach(() => vi.restoreAllMocks());
  it('RED: French default carries only inviter, link and expiry', async () => {
    const fetchMock = okTem();
    await sendInviteMail(input);
    const body = lastPayload(fetchMock);
    expect(body.subject).toBe('Invitation à rejoindre Sentropic');
    expect(body.text).toContain('owner@example.com vous invite sur Sentropic.');
    expect(body.text).toContain('https://pages.sent-tech.ca/invitations/0196a2f0-0000-7000-8000-0000000000a1');
    expect(body.text).toContain('2026-12-03 00:00 UTC');
  });

  it('RED: English variant mirrors the French structure', async () => {
    const fetchMock = okTem();
    await sendInviteMail({ ...input, locale: 'en' });
    const body = lastPayload(fetchMock);
    expect(body.subject).toBe('Invitation to join Sentropic');
    expect(body.text).toContain('owner@example.com invites you to Sentropic.');
    expect(body.text).toContain('2026-12-03 00:00 UTC');
  });

  it('RED: variables are escaped in HTML', async () => {
    const fetchMock = okTem();
    await sendInviteMail({ ...input, inviterAddress: 'own<script>er@example.com' });
    const body = lastPayload(fetchMock);
    expect(body.html).not.toContain('<script>');
    expect(body.html).toContain('own&lt;script&gt;er@example.com');
  });

  it('RED: unknown locale is refused', async () => {
    await expect(sendInviteMail({ ...input, locale: 'de' as 'fr' })).rejects.toThrow();
  });
});

