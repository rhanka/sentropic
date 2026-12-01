import type { IdentityDeferredMailV1 } from '@sentropic/cluster-mesh/identity/auth-hono';
import { sendTransactionalEmail } from '../scw-tem-client';

/** Called only after the CM runner acknowledges commit; transport errors contain no proof material. */
export async function sendCmDeferredMail(intent: IdentityDeferredMailV1): Promise<void> {
  try {
    const escapeHtml = (value: string) => value.replace(/[&<>"']/g, character =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!);
    if (intent.kind === 'code') {
      await sendTransactionalEmail({ to: intent.email, subject: 'Votre code de vérification Sentropic',
        text: `Bonjour,\n\nVotre code de vérification est : ${intent.code}\n\nCe code est valide pendant 10 minutes.\n\nL'équipe Sentropic`,
        html: `<p>Bonjour,</p><p>Votre code de vérification est : <strong>${escapeHtml(intent.code)}</strong></p>
        <p>Ce code est valide pendant 10 minutes.</p><p>L'équipe Sentropic</p>` });
      return;
    }
    if (intent.kind === 'magic_link') {
      await sendTransactionalEmail({ to: intent.email, subject: 'Votre lien de connexion Sentropic',
        text: `Bonjour,\n\nConnectez-vous : ${intent.url}\n\nCe lien est valide pendant 10 minutes.\n\nL’équipe Sentropic`,
        html: `<p>Bonjour,</p><p><a href="${escapeHtml(intent.url)}">Se connecter à Sentropic</a></p>
        <p>Ce lien est valide pendant 10 minutes.</p><p>L’équipe Sentropic</p>` });
      return;
    }
    if (intent.kind === 'invitation') {
      const target = escapeHtml(intent.target);
      const role = escapeHtml(intent.role);
      const expiresAt = escapeHtml(intent.expiresAt);
      await sendTransactionalEmail({ to: intent.email, subject: 'Your Sentropic invitation',
        text: `Hello,\n\nYou have been invited to a ${intent.target} as ${intent.role}. Accept by ${intent.expiresAt}.\n\nOpen your invitation: ${intent.url}\n\nThe Sentropic team`,
        html: `<p>Hello,</p><p>You have been invited to a <strong>${target}</strong> as <strong>${role}</strong>. Accept by ${expiresAt}.</p>
        <p><a href="${escapeHtml(intent.url)}">Open your invitation</a></p><p>The Sentropic team</p>` });
      return;
    }
    if (intent.kind === 'invite_approval_needed') {
      const membership = intent.scope === 'tenant' ? 'tenant membership' : 'account membership';
      const tenant = intent.tenantId ? ` (tenant ${escapeHtml(intent.tenantId)})` : '';
      await sendTransactionalEmail({ to: intent.email, subject: 'Sentropic approval requested',
        text: `Hello,\n\nReview ${membership} for subject ${intent.subject} by ${intent.heldUntil}.${intent.tenantId ? ` Tenant: ${intent.tenantId}.` : ''}\n\nOpen the approval queue: ${intent.url}\n\nThe Sentropic team`,
        html: `<p>Hello,</p><p>Review ${membership} for subject <strong>${escapeHtml(intent.subject)}</strong> by ${escapeHtml(intent.heldUntil)}.${tenant}</p>
        <p><a href="${escapeHtml(intent.url)}">Open the approval queue</a></p><p>The Sentropic team</p>` });
      return;
    }
    const stage = escapeHtml(intent.stage);
    await sendTransactionalEmail({ to: intent.email, subject: 'Continue your Sentropic invitation',
      text: `Hello,\n\n${intent.stage}. Open your invitation: ${intent.url}\n\nThe Sentropic team`,
      html: `<p>Hello,</p><p>${stage}. Open your invitation below.</p>
      <p><a href="${escapeHtml(intent.url)}">Open your invitation</a></p><p>The Sentropic team</p>` });
  } catch { throw new Error('identity_mail_delivery_failed'); }
}
