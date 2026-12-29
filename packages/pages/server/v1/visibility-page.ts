import type { SiteActor } from '../ports.ts';
import { RequestError } from '../router.ts';
import { failurePage, formPage, plainLine, readOnlyPage, type Say, sayFor, signedInAs } from './form-page.ts';
import { maxOpenPages, type PublicPages, type Visibility } from './public-pages.ts';

export const visibilityPath = /^\/p\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/visibility$/;
export const visibilityUrl = (site: string, artifactId: string, to: Visibility) => `${site}/p/${artifactId}/visibility?to=${to}`;

const button = (to: Visibility | 'block' | 'unblock', label: string) => `<form method="post" action="?to=${to}"><button>${label}</button></form>`;
const paragraphs = (...texts: string[]) => texts.map((text) => `<p>${text}</p>`).join('');

/** A title, then what to do. */
function refusal(say: Say, code: string, actor: SiteActor): [heading: string, text: string] {
  switch (code) {
    case 'email_not_verified': return [say("L'adresse e-mail de ton compte n'est pas vérifiée.", 'The email address of your account is not verified.'),
      say('Vérifie-la, puis réessaie.', 'Verify it, then try again.')];
    case 'not_published': return [say("Cette page n'a encore aucune version publiée.", 'This page has no published version yet.'),
      say("Publie-la d'abord, puis reviens ici.", 'Publish it first, then come back here.')];
    case 'limit_exceeded': return [say(`Tu as déjà ${maxOpenPages} pages ouvertes à tous, c'est le maximum.`,
      `You already have ${maxOpenPages} pages open to everyone, which is the maximum.`),
    say('Referme-en une, puis réessaie.', 'Close one, then try again.')];
    case 'own_account': return [say("C'est ton propre compte.", 'This is your own account.'),
      say('Un autre administrateur doit le faire.', 'Another administrator must do this.')];
    default: return [say("Cette page n'existe pas, ou appartient à un autre compte.", 'This page does not exist, or belongs to another account.'),
      signedInAs(say, actor)];
  }
}

/** For an administrator: blocks or unblocks the account that owns the page. */
async function accountPage(say: Say, pages: PublicPages, artifactId: string, actor: SiteActor) {
  const text = paragraphs(say(
    'Un compte bloqué ne lit et ne publie plus rien, et ses pages ouvertes à tous se ferment aussitôt. Une nouvelle connexion ne le débloque pas.',
    'A blocked account reads and publishes nothing, and its pages open to everyone close at once. Signing in again does not unblock it.'));
  return await pages.isBlocked(artifactId, actor)
    ? formPage(say, say('Le propriétaire de cette page est bloqué', 'The owner of this page is blocked'), text + button('unblock', say('Débloquer le compte', 'Unblock the account')))
    : formPage(say, say('Bloquer le propriétaire de cette page ?', 'Block the owner of this page?'), text + button('block', say('Bloquer le compte', 'Block the account')));
}

const english: Say = (_fr, en) => en;

async function statePage(pages: PublicPages, artifactId: string, actor: SiteActor, to: 'private' | 'neutral') {
  const { title, visibility, isOwner } = await pages.look(artifactId, actor, to);
  const name = `<p>Page: <strong>${plainLine(title) || artifactId}</strong></p>`;
  const link = (url: string) => `<a href="${url}">${url}</a>`;
  if (to === 'private') {
    const block = actor.admin && !isOwner ? '<p><a href="?to=block">Block the account of its owner</a></p>' : '';
    const named = 'Only the people named by its owner can open a private page, signed in.';
    return visibility === 'private'
      ? formPage(english, 'This page is private', `${name}<p>${named}</p>${isOwner ? '<p><a href="?to=neutral">Open it to everyone</a></p>' : ''}${block}`)
      : formPage(english, 'Make this page private?', `${name}<p>Everyone can open it now: ${link(pages.publicUrl(artifactId, visibility))}</p>
        <p>${named} Copies kept by visitors remain.</p>${button('private', 'Make private')}${block}`);
  }
  const address = pages.publicUrl(artifactId, to);
  return visibility === to
    ? formPage(english, 'Everyone can open this page', `${name}<p>Public address: ${link(address)}</p>
      <p>Every later version is public at once.</p>${button('private', 'Make private')}`)
    : formPage(english, 'Open this page to everyone?', `${name}<p>It is ${visibility} now. Its public address will be <code>${address}</code></p>
      <p>Everyone on the Internet can read and copy it, without an account.</p><p>Every later version is public at once.</p>
      ${button(to, 'Open to everyone')}<p>You can make it private again here at any time.</p>`);
}

/** Where the owner opens a page to everyone, or closes it. The session of the browser is the only proof accepted. */
export async function visibilityPage(pages: PublicPages, artifactId: string, { method, search, actor, readOnly, language }:
  { method: string; search: URLSearchParams; actor: SiteActor | null; readOnly: boolean; language?: string }) {
  const say = sayFor(language);
  const to = search.get('to');
  const account = actor?.admin === true && (to === 'block' || to === 'unblock');
  const known = (account || to === 'private' || to === 'neutral') && search.size === 1;
  if (!known || (method !== 'GET' && method !== 'POST')) {
    return formPage(say, say('Ce lien est incomplet ou incorrect.', 'This link is incomplete or incorrect.'),
      paragraphs(say("Rien n'a changé.", 'Nothing has changed.')), known ? 405 : 400);
  }
  const here = `/p/${artifactId}/visibility?to=${to}`;
  const go = (location: string) => new Response(null, { status: 303, headers: { Location: location } });
  if (!actor) return go(`/auth/login?${new URLSearchParams({ return_to: here })}`);
  if (readOnly) return readOnlyPage(say);
  try {
    if (method === 'POST') {
      if (to === 'block' || to === 'unblock') await pages.setBlocked(artifactId, actor, to === 'block');
      else await pages.setVisibility(artifactId, actor, to, 'site');
      // The page that follows reads the state again.
      return go(here);
    }
    return to === 'block' || to === 'unblock' ? await accountPage(say, pages, artifactId, actor)
      : await statePage(pages, artifactId, actor, to);
  } catch (cause) {
    if (!(cause instanceof RequestError)) return failurePage(say, method === 'POST', here);
    const [heading, text] = refusal(say, cause.code, actor);
    return formPage(say, heading, paragraphs(text), cause.status);
  }
}
