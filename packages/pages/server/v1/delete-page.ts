import { userKeyFor } from '../adapters/s3.ts';
import type { SiteActor } from '../ports.ts';
import type { DeleteConfirmation } from './delete-confirmation.ts';
import { failurePage, formPage, quotedTitle, readOnlyPage, sayFor, signedInAs } from './form-page.ts';

/** Where the owner confirms a deletion in a browser. The caller asks for the deletion again afterwards. */
export async function deletePage(confirmation: Pick<DeleteConfirmation, 'read' | 'approve'>, ref: string,
  { method, path, actor, readOnly, language }: { method: 'GET' | 'POST'; path: string; actor: SiteActor | null;
    readOnly: boolean; language: string | null }) {
  const say = sayFor(language);
  // A link, not a redirect: an account whose address is not verified comes back here without a session.
  if (!actor) {
    return formPage(say, say('Connectez-vous pour confirmer cette suppression', 'Sign in to confirm this deletion'),
      `<p>${say("L'adresse e-mail de votre compte doit être vérifiée.", 'The email address of your account must be verified.')}</p>
      <p><a href="/auth/login?${new URLSearchParams({ return_to: path })}">${say('Se connecter', 'Sign in')}</a></p>`, 401);
  }
  if (readOnly) return readOnlyPage(say);
  const actorId = userKeyFor(actor.iss, actor.sub);
  try {
    if (method === 'POST' && await confirmation.approve(ref, actorId)) {
      // The page that follows reads the state again.
      return new Response(null, { status: 303, headers: { Location: path } });
    }
    const challenge = method === 'GET' ? await confirmation.read(ref, actorId) : undefined;
    if (!challenge) {
      return formPage(say, say("Ce lien n'est plus valable, ou appartient à un autre compte",
        'This link is no longer valid, or belongs to another account'), `<p>${signedInAs(say, actor)}</p>`, 404);
    }
    const name = quotedTitle(say, challenge.title, '');
    const page = `${name && `<p>${name}</p>`}<p><small>${challenge.artifactId}</small></p>`;
    return challenge.approved
      ? formPage(say, say('Votre accord est enregistré', 'Your approval is saved'), `${page}<p>${say(
        "La page n'est pas encore supprimée. Retournez à votre assistant et dites-lui que c'est fait : il terminera la suppression.",
        'The page is not deleted yet. Go back to your assistant and say it is done: it will finish the deletion.')}</p>`)
      : formPage(say, say('Supprimer cette page ?', 'Delete this page?'), `${page}<p>${say(
        "L'accès à la page et à toutes ses versions sera retiré définitivement.",
        'This permanently removes access to the page and all its versions.')}</p>
        <form method="post"><button>${say('Supprimer définitivement', 'Delete permanently')}</button></form>`);
  } catch {
    return failurePage(say, method === 'POST', path);
  }
}
