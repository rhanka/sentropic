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
const UNTIL = '2026-12-03 00:00 UTC';

describe('N6 single standard invitation mail', () => {
  afterEach(() => vi.restoreAllMocks());
  it('RED: French default renders the exact frozen body', async () => {
    const fetchMock = okTem();
    await sendInviteMail(input);
    const body = lastPayload(fetchMock);
    expect(body.subject).toBe('Invitation à rejoindre Sentropic');
    expect(body.text).toBe(
      `Bonjour,\n\nowner@example.com vous invite sur Sentropic.\nOuvrir l'invitation : ${input.entryUrl}\nCréez votre compte, ou connectez-vous, avec cette adresse e-mail. Tant que l'invitation est valable, un compte créé avec cette adresse est approuvé dès sa création.\nL'invitation expire le ${UNTIL}. La personne qui vous invite peut la retirer avant.\nL'équipe Sentropic`,
    );
    expect(body.html).toBe(
      `<p>Bonjour,</p><p><strong>owner@example.com</strong> vous invite sur Sentropic.</p><p>Ouvrir l'invitation : <a href="${input.entryUrl}">${input.entryUrl}</a></p><p>Créez votre compte, ou connectez-vous, avec cette adresse e-mail. Tant que l'invitation est valable, un compte créé avec cette adresse est approuvé dès sa création.</p><p>L'invitation expire le ${UNTIL}. La personne qui vous invite peut la retirer avant.</p><p>L'équipe Sentropic</p>`,
    );
  });

  it('RED: English variant renders the exact frozen body', async () => {
    const fetchMock = okTem();
    await sendInviteMail({ ...input, locale: 'en' });
    const body = lastPayload(fetchMock);
    expect(body.subject).toBe('Invitation to join Sentropic');
    expect(body.text).toBe(
      `Hello,\n\nowner@example.com invites you to Sentropic.\nOpen the invitation: ${input.entryUrl}\nCreate your account, or sign in, with this email address. While the invitation is valid, an account created with this address is approved as soon as it is created.\nThe invitation expires on ${UNTIL}. The person who invited you can withdraw it earlier.\nThe Sentropic team`,
    );
    expect(body.html).toBe(
      `<p>Hello,</p><p><strong>owner@example.com</strong> invites you to Sentropic.</p><p>Open the invitation: <a href="${input.entryUrl}">${input.entryUrl}</a></p><p>Create your account, or sign in, with this email address. While the invitation is valid, an account created with this address is approved as soon as it is created.</p><p>The invitation expires on ${UNTIL}. The person who invited you can withdraw it earlier.</p><p>The Sentropic team</p>`,
    );
  });

  it('RED: HTML keeps the visible link text', async () => {
    const fr = okTem();
    await sendInviteMail(input);
    expect(String(lastPayload(fr).html)).toContain(`>${input.entryUrl}</a>`);
    const en = okTem();
    await sendInviteMail({ ...input, locale: 'en' });
    expect(String(lastPayload(en).html)).toContain(`>${input.entryUrl}</a>`);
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
