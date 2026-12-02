import { sendTransactionalEmail } from '../scw-tem-client';

// Release A re-cut N6: the single standard invitation mail. French is the
// default and `locale: "en"` selects the English variant. The only variables
// are the inviter's verified account address, the bound entry link and the
// expiry as `YYYY-MM-DD HH:mm UTC`. No display names, product names, free
// text, tracking or secrets.

export type InviteMailLocale = 'fr' | 'en';

export interface InviteMailInput {
  readonly to: string;
  readonly inviterAddress: string;
  readonly entryUrl: string;
  readonly expiresAtMs: number;
  readonly locale?: InviteMailLocale;
  readonly signal?: AbortSignal;
}

const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (character) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!);

export const formatInviteExpiry = (expiresAtMs: number): string => {
  if (!Number.isInteger(expiresAtMs)) throw new Error('invalid_expiry');
  return `${new Date(expiresAtMs).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
};

export async function sendInviteMail(input: InviteMailInput): Promise<void> {
  const { to, inviterAddress, entryUrl, expiresAtMs, locale = 'fr', signal } = input;
  if (locale !== 'fr' && locale !== 'en') throw new Error('invalid_locale');
  if (to.length === 0 || inviterAddress.length === 0 || entryUrl.length === 0) {
    throw new Error('invalid_invite_mail');
  }
  const until = formatInviteExpiry(expiresAtMs);
  const inviterHtml = escapeHtml(inviterAddress);
  const urlHtml = escapeHtml(entryUrl);
  const { subject, text, html } = locale === 'en'
    ? {
      subject: 'Invitation to join Sentropic',
      text: `Hello,\n\n${inviterAddress} invites you to Sentropic.\nOpen the invitation: ${entryUrl}\nCreate your account, or sign in, with this email address. While the invitation is valid, an account created with this address is approved as soon as it is created.\nThe invitation expires on ${until}. The person who invited you can withdraw it earlier.\nThe Sentropic team`,
      html: `<p>Hello,</p><p><strong>${inviterHtml}</strong> invites you to Sentropic.</p><p>Open the invitation: <a href="${urlHtml}">${urlHtml}</a></p><p>Create your account, or sign in, with this email address. While the invitation is valid, an account created with this address is approved as soon as it is created.</p><p>The invitation expires on ${until}. The person who invited you can withdraw it earlier.</p><p>The Sentropic team</p>`,
    }
    : {
      subject: 'Invitation à rejoindre Sentropic',
      text: `Bonjour,\n\n${inviterAddress} vous invite sur Sentropic.\nOuvrir l'invitation : ${entryUrl}\nCréez votre compte, ou connectez-vous, avec cette adresse e-mail. Tant que l'invitation est valable, un compte créé avec cette adresse est approuvé dès sa création.\nL'invitation expire le ${until}. La personne qui vous invite peut la retirer avant.\nL'équipe Sentropic`,
      html: `<p>Bonjour,</p><p><strong>${inviterHtml}</strong> vous invite sur Sentropic.</p><p>Ouvrir l'invitation : <a href="${urlHtml}">${urlHtml}</a></p><p>Créez votre compte, ou connectez-vous, avec cette adresse e-mail. Tant que l'invitation est valable, un compte créé avec cette adresse est approuvé dès sa création.</p><p>L'invitation expire le ${until}. La personne qui vous invite peut la retirer avant.</p><p>L'équipe Sentropic</p>`,
    };
  try {
    await sendTransactionalEmail({ to, subject, text, html, ...(signal ? { signal } : {}) });
  } catch { throw new Error('identity_mail_delivery_failed'); }
}
