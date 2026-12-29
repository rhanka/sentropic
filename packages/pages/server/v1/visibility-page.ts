import { pageIdPattern } from '../../shell/svelte/host.ts';
import type { SiteActor } from '../ports.ts';
import { RequestError } from '../request-error.ts';
import { failurePage, formPage, plainLine, quotedTitle, readOnlyPage, type Say, sayFor, signedInAs } from './form-page.ts';
import { defaultProtection, type NextSuspension, type Refusal } from './public-checks.ts';
import { AccountRefused, CheckRefused, type PublicPages, type Visibility, windowState } from './public-pages.ts';
import type { Reason, ReasonCode } from './public-rules.ts';

export const visibilityPath = /^\/p\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/visibility$/;
export const visibilityUrl = (site: string, artifactId: string, to: Visibility) => `${site}/p/${artifactId}/visibility?to=${to}`;

export const wantsVisibilityJson = (accept: string | undefined) => accept?.split(',').some((entry) => {
  const [type, ...parameters] = entry.trim().toLowerCase().split(';');
  return type === 'application/json' && !parameters.some((value) => /^\s*q\s*=\s*0(?:\.0*)?\s*$/.test(value));
}) === true;
const jsonHeaders = { 'Cache-Control': 'no-store', Vary: 'Accept, Content-Type' };
export const visibilityError = (status: number, code: string, details = {}, retryAfter?: number) =>
  Response.json({ error: { code, ...details } }, { status,
    headers: { ...jsonHeaders, ...(retryAfter !== undefined && { 'Retry-After': String(retryAfter) }) } });

async function visibilityJson(pages: PublicPages, artifactId: string, actor: SiteActor) {
  const { visibility, state, isOwner, blocked, currentCheck, checkedReleaseId, account, causedSuspension } = await pages.look(artifactId, actor, 'private');
  const refused = currentCheck?.verdict === 'refused' || currentCheck?.verdict === 'bad';
  const publicReleaseId = state?.publicReleaseId ?? null;
  const contact = pages.settings.contact;
  return Response.json({
    state: blocked ? 'private' : account?.suspension ? 'suspended' : windowState(state?.publicState ?? (refused ? 'refused' : 'private')),
    visibility: blocked ? 'private' : visibility, publicReleaseId, checkedReleaseId, isOwner, blocked,
    publicUrl: pages.publicUrl(artifactId, visibility === 'private' || blocked ? 'neutral' : visibility),
    reasons: blocked ? [] : account?.suspension ? refusalReasons(account.suspension) : state?.reasons ?? (refused ? currentCheck?.reasons : undefined) ?? [],
    counts: Boolean(account && currentCheck?.verdict === 'bad'),
    causedSuspension: actor.admin && causedSuspension,
    ...(account && { next: account.next }),
    ...(account?.suspension && { suspension: refusalDetails(account.suspension) }),
    ...(contact && { contact, reportUrl: reportUrl(contact, artifactId) }),
  }, { headers: jsonHeaders });
}

const reasonWords: Record<ReasonCode, (say: Say, maxMiB?: number) => string> = {
  password_field: (say) => say('Elle demande un mot de passe ou un code.', 'It asks for a password or a code.'),
  card_field: (say) => say('Elle demande un numéro de carte.', 'It asks for a card number.'),
  program_link: (say) => say('Elle propose un programme à installer ou une commande à coller.', 'It offers a program to install or a command to paste.'),
  leaves_page: (say) => say('Elle envoie le visiteur vers un autre site sans clic.', 'It sends the visitor to another site without a click.'),
  hidden_code: (say) => say('Une partie de son code est cachée. Le code compressé par un outil habituel est accepté ; un code encodé pour ne pas être lu ne l’est pas.',
    'Some of its code is hidden. Code compressed by a standard tool is accepted. Code encoded to keep it from being read is refused.'),
  secret: (say) => say('Elle contient une clé secrète.', 'It contains a secret key.'),
  too_large: (say, n = defaultProtection.check.maxTextMiB) => say(`Elle est trop grande pour être vérifiée : ${n} Mo de texte au plus.`, `It is too large to check. The limit is ${n} MB of text.`),
  collects: (say) => say("La page demande un mot de passe ou un numéro de carte et l'envoie vers un autre site.", 'The page asks for a password or card number and sends it to another site.'),
  administrator: (say) => say("Un administrateur l'a refusée.", 'An administrator refused it.'),
  not_checked: (say) => say("Elle n'a pas pu être vérifiée.", 'It could not be checked.'),
};
const refusalReasons = (refusal: Refusal): Reason[] => refusal.reasons.flatMap(({ code, path, line, maxMiB, detail }) =>
  Object.hasOwn(reasonWords, code) ? [{ code: code as ReasonCode,
    ...(typeof path === 'string' && { path }), ...(typeof line === 'number' && { line }),
    ...(typeof maxMiB === 'number' && { maxMiB }), ...(detail === 'markup_limit' && { detail }) }] : []);
const refusalDetails = ({ code, retryAt, retryAfterSeconds, limit }: Refusal) => ({ code, retryAt, retryAfterSeconds, ...(limit && { limit }) });
/** One reason, then its file and its line. The path is written as it was published: HTML needs it escaped. */
export const reasonText = (say: Say, { code, path, line, maxMiB, detail }: Reason, plain = (text: string) => text) =>
  (detail === 'markup_limit' ? say('Une partie du balisage est trop grande pour être vérifiée.', 'Part of the markup is too large to check.')
    : reasonWords[code](say, maxMiB)) + (path === undefined ? ''
  : line === undefined ? say(` Fichier ${plain(path)}.`, ` File ${plain(path)}.`) : say(` Fichier ${plain(path)}, ligne ${line}.`, ` File ${plain(path)}, line ${line}.`));
export const reopenedByAdministrator = (say: Say, contact?: string) => contact
  ? say(`Seul un administrateur peut rouvrir : écrivez à ${contact} avec le lien de la page.`, `Only an administrator can reopen: write to ${contact} with the link of the page.`)
  : say('Seul un administrateur peut rouvrir.', 'Only an administrator can reopen.');

const button = (to: Visibility | 'block' | 'unblock' | 'lift', label: string) => `<form method="post" action="?to=${to}"><button>${label}</button></form>`;
const paragraphs = (...texts: string[]) => texts.map((text) => `<p>${text}</p>`).join('');
const reportUrl = (contact: string, artifactId: string) => `mailto:${encodeURIComponent(contact)}?subject=${encodeURIComponent(`[Signalement Pages] ${artifactId}`)}`;
const reportLink = (say: Say, artifactId: string, contact?: string) => {
  if (!contact) return '';
  const address = `<a href="${reportUrl(contact, artifactId)}">${plainLine(contact)}</a>`;
  return paragraphs(say(`Un problème avec une page ? Écrivez à ${address} en collant son lien.`,
    `A problem with a page? Write to ${address} and include its link.`));
};

/** A title, then what to do. */
function refusal(say: Say, code: string, actor: SiteActor, maxOpenPages: number): [heading: string, text: string] {
  switch (code) {
    case 'email_not_verified': return [say("L'adresse e-mail de votre compte n'est pas vérifiée", 'The email address of your account is not verified'),
      say('Vérifiez-la, puis réessayez.', 'Verify it, then try again.')];
    case 'not_published': return [say("Cette page n'a encore aucune version publiée", 'This page has no published version yet'),
      say("Publiez-la d'abord, puis réessayez.", 'Publish it first, then try again.')];
    case 'limit_exceeded': return [say(`Vous avez déjà ${maxOpenPages} pages ouvertes à tous, c'est le maximum`,
      `You already have ${maxOpenPages} pages open to everyone, which is the maximum`),
    say('Refermez-en une, puis réessayez.', 'Close one, then try again.')];
    case 'own_account': return [say("C'est votre propre compte", 'This is your own account'),
      say('Un autre administrateur doit le faire.', 'Another administrator must do this.')];
    default: return [say("Cette page n'est pas accessible avec ce compte", 'This page is not available with this account'),
      signedInAs(say, actor)];
  }
}

/** For an administrator: blocks or unblocks the account that owns the page. */
async function accountPage(say: Say, pages: PublicPages, artifactId: string, actor: SiteActor) {
  const { title, blocked } = await pages.lookAtOwner(artifactId, actor);
  const text = paragraphs(quotedTitle(say, title, artifactId), say(
    'Un compte bloqué ne peut plus publier ni ouvrir de page privée. Ses pages ouvertes à tous se ferment aussitôt. Une nouvelle connexion ne le débloque pas.',
    'A blocked account can no longer publish or open private pages. Its pages open to everyone close at once. Signing in again does not unblock it.'));
  return blocked
    ? formPage(say, say('Le propriétaire de cette page est bloqué', 'The owner of this page is blocked'),
      paragraphs(quotedTitle(say, title, artifactId), say('Ses pages ouvertes à tous sont fermées.', 'Their public pages are closed.')) +
      button('unblock', say('Débloquer le compte', 'Unblock the account')) +
      paragraphs(say('Ce compte pourra de nouveau publier. Le propriétaire pourra rouvrir ses pages une par une.',
        'This account will be able to publish again. The owner can reopen their pages one by one.')))
    : formPage(say, say('Bloquer le propriétaire de cette page ?', 'Block the owner of this page?'), text +
      button('block', say('Bloquer le compte', 'Block the account')) + paragraphs(`<a href="?to=private">${say('Annuler', 'Cancel')}</a>`));
}

const cannotOpen = (say: Say) => say('Cette version ne peut pas être ouverte à tout le monde', 'This version cannot be opened to everyone');
const refresh = (say: Say, to: Visibility) => paragraphs(`<a href="?to=${to}">${say('Actualiser', 'Refresh')}</a>`);
const previous = (say: Say) => say('Les visiteurs voient encore la version précédente.', 'Visitors can still see the previous version.');
const closeButton = (say: Say) => button('private', say('Refermer la page', 'Close the page'));
const addressLink = (address: string) => paragraphs(`<a href="${address}">${address}</a>`);
const duration = (say: Say, seconds: number) => {
  if (seconds < 60) return `${seconds} s`;
  if (seconds < 3600) return `${Math.ceil(seconds / 60)} min`;
  if (seconds < 86400) return `${Math.ceil(seconds / 3600)} h`;
  return say(`${Math.ceil(seconds / 86400)} j`, `${Math.ceil(seconds / 86400)} d`);
};
const nextWarning = (say: Say, next: NextSuspension) => 'minutes' in next
  ? say(`Si une page envoie un mot de passe ou un numéro de carte vers un autre site, l'ouverture sera suspendue pendant ${duration(say, next.minutes * 60)}.`,
    `If a page sends a password or card number to another site, opening will be suspended for ${duration(say, next.minutes * 60)}.`)
  : say("Si une page envoie un mot de passe ou un numéro de carte vers un autre site, l'ouverture sera suspendue jusqu'à la réponse d'un administrateur.",
    'If a page sends a password or card number to another site, opening will be suspended until an administrator responds.');
const suspendedTitle = (say: Say) => say("L'ouverture à tous est suspendue", 'Opening to everyone is suspended');
const liftLabel = (say: Say) => say('Lever la suspension', 'Lift suspension');
const until = (say: Say, next: NextSuspension) => 'minutes' in next
  ? say(`pendant ${duration(say, next.minutes * 60)}`, `for ${duration(say, next.minutes * 60)}`)
  : say("jusqu'à la réponse d'un administrateur", 'until an administrator responds');
function suspensionText(say: Say, refusal: Refusal, next?: NextSuspension, contact?: string) {
  const wait = refusal.retryAfterSeconds;
  return paragraphs(...refusalReasons(refusal).map((reason) => reasonText(say, reason, plainLine)),
    wait === null ? reopenedByAdministrator(say, contact && plainLine(contact))
      : say(`Réessayez dans ${duration(say, wait)}.`, `Try again in ${duration(say, wait)}.`),
    say('Vos pages privées restent disponibles.', 'Your private pages remain available.'),
    ...(next ? [nextWarning(say, next)] : []));
}
/** Why, then what to do. */
const explained = (say: Say, reasons: readonly Reason[], contact?: string, next?: NextSuspension) => paragraphs(...reasons.map((reason) => reasonText(say, reason, plainLine)),
  reasons.some(({ code }) => code === 'administrator') ? reopenedByAdministrator(say, contact && plainLine(contact))
    : say('Corrigez-la, publiez une nouvelle version, puis réessayez.', 'Fix it, publish a new version, then try again.'),
  ...(next && reasons.some(({ code }) => code === 'password_field' || code === 'card_field') ? [nextWarning(say, next)] : []));

type Decision = 'accept' | 'refuse';
type Review = NonNullable<Awaited<ReturnType<PublicPages['look']>>['review']>;
const decisionLabel = (say: Say, to: Decision) => to === 'accept'
  ? say('Accepter cette version (fausse alerte)', 'Accept this version (false alarm)')
  : say('Refuser cette version', 'Refuse this version');
const decisionLink = (to: Decision, releaseId: string) => `?to=${to}&amp;version=${releaseId}`;
const refusedVersion = ({ verdict }: Review) => verdict === 'refused' || verdict === 'bad';

/** For an administrator, on the present version. */
function decisions(say: Say, review: Review, isOpen: boolean) {
  if (!review.verdict) return '';
  const { releaseId, reasons } = review;
  const link = (to: Decision) => paragraphs(`<a href="${decisionLink(to, releaseId)}">${decisionLabel(say, to)}</a>`);
  const closed = refusedVersion(review);
  return (closed && !isOpen ? paragraphs(...reasons.map((reason) => reasonText(say, reason, plainLine))) : '') +
    (closed ? link('accept') : isOpen ? link('refuse') : '');
}

async function decisionPage(say: Say, pages: PublicPages, artifactId: string, actor: SiteActor, to: Decision, version: string) {
  const { title, visibility, blocked, review, account, causedSuspension } = await pages.look(artifactId, actor, 'private');
  if (blocked || !review?.verdict || review.releaseId !== version || refusedVersion(review) !== (to === 'accept') || (to === 'refuse' && visibility === 'private')) {
    throw new RequestError(404, 'page_not_found');
  }
  const accepting = to === 'accept';
  const heading = accepting ? say('Accepter cette version malgré les alertes ?', 'Accept this version despite the alerts?')
    : say('Confirmer le refus par un administrateur ?', 'Confirm refusal by an administrator?');
  const result = !accepting ? account ? say(`Cette version sera refusée et l'ouverture sera suspendue ${until((fr) => fr, account.next)}.`,
    `This version will be refused and opening will be suspended ${until((_fr, en) => en, account.next)}.`)
    : say('Cette version sera refusée.', 'This version will be refused.')
    : visibility === 'private' ? say("Le propriétaire pourra l'ouvrir.", 'The owner will be able to open it.')
    : say('Les visiteurs verront cette version aussitôt.', 'Visitors will see this version immediately.');
  const consequence = accepting && causedSuspension
    ? paragraphs(say('Ce refus ne compte plus.', 'This refusal no longer counts.'),
      say("La suspension qu'elle a causée est levée.", 'The suspension it caused has been lifted.')) : '';
  return formPage(say, heading, paragraphs(quotedTitle(say, title, artifactId), say(`Version ${version}`, `Version ${version}`),
    ...review.reasons.map((reason) => reasonText(say, reason, plainLine)), result) + consequence +
    `<form method="post" action="${decisionLink(to, version)}"><button>${decisionLabel(say, to)}</button></form>` +
    paragraphs(`<a href="?to=private">${say('Annuler', 'Cancel')}</a>`));
}

async function liftPage(say: Say, pages: PublicPages, artifactId: string, actor: SiteActor) {
  const { title, account } = await pages.look(artifactId, actor, 'private');
  if (!actor.emailVerified || account?.suspension?.code !== 'administrator_required') throw new RequestError(404, 'page_not_found');
  return formPage(say, say('Remettre le compteur de refus graves à zéro et autoriser de nouveaux essais ?',
    'Reset the serious refusal counter and allow new attempts?'), paragraphs(quotedTitle(say, title, artifactId)) +
    button('lift', liftLabel(say)) + paragraphs(`<a href="?to=private">${say('Annuler', 'Cancel')}</a>`));
}

/** The page follows the state read from the database. `to` only matters while the page is private. */
async function statePage(say: Say, pages: PublicPages, artifactId: string, actor: SiteActor, to: 'private' | 'neutral') {
  const { title, visibility, isOwner, blocked, state, review, currentCheck, account } = await pages.look(artifactId, actor, to);
  const name = quotedTitle(say, title, artifactId);
  const open = say('Ouvrir à tout le monde', 'Open to everyone');
  const block = (review ? decisions(say, review, visibility !== 'private') : '') + (actor.admin && !isOwner
    ? paragraphs(say('Compte du propriétaire', 'Owner’s account'), `<a href="?to=block">${say('Bloquer le compte', 'Block the account')}</a>`) : '');
  if (blocked) {
    return formPage(say, say('Le propriétaire de cette page est bloqué', 'The owner of this page is blocked'),
      paragraphs(name, say('Ses pages ouvertes à tous sont fermées.', 'Their public pages are closed.'),
        `<a href="?to=unblock">${say('Débloquer le compte', 'Unblock the account')}</a>`));
  }
  const close = closeButton(say);
  const publicAddress = state?.publicReleaseId ? pages.publicUrl(artifactId, state.visibility) : undefined;
  const publicLink = publicAddress ? addressLink(publicAddress) : '';
  const currentStatus = paragraphs(publicAddress
    ? state?.publicState === 'open' ? say('État actuel : Publique', 'Current status: Public')
      : say('État actuel : Publique (version précédente)', 'Current status: Public (previous version)')
    : say('État actuel : Fermée', 'Current status: Closed'));
  if (account?.suspension) {
    const lift = actor.admin && actor.emailVerified ? account.suspension.code === 'administrator_required'
      ? paragraphs(`<a href="?to=lift">${liftLabel(say)}</a>`) : button('lift', liftLabel(say)) : '';
    return formPage(say, suspendedTitle(say), paragraphs(name) + currentStatus +
      suspensionText(say, account.suspension, account.next, pages.settings.contact) + publicLink +
      refresh(say, to) + (visibility !== 'private' ? close : '') + block + lift + reportLink(say, artifactId, pages.settings.contact));
  }
  if (visibility === 'private' && (currentCheck?.verdict === 'bad' || currentCheck?.verdict === 'refused')) {
    return formPage(say, cannotOpen(say), paragraphs(name) + currentStatus + explained(say, currentCheck.reasons, pages.settings.contact, account?.next) +
      refresh(say, to) + paragraphs(`<a href="/p/${artifactId}">${say('Voir ma page', 'View my page')}</a>`) + block +
      reportLink(say, artifactId, pages.settings.contact));
  }
  if (visibility !== 'private') {
    const address = pages.publicUrl(artifactId, visibility);
    if (state?.publicState !== 'open') {
      const refused = state?.publicState === 'refused';
      return formPage(say, refused ? cannotOpen(say) : say('Vérification en cours', 'Check in progress'), paragraphs(name) +
        currentStatus + (refused ? explained(say, state?.reasons ?? [], pages.settings.contact, account?.next) : '') +
        (state?.publicReleaseId ? paragraphs(previous(say)) + publicLink
          : paragraphs(isOwner ? say("Votre page n'est pas encore ouverte.", 'Your page is not open yet.') : say("Cette page n'est pas encore ouverte.", 'This page is not open yet.'))) +
        refresh(say, to) + close + block);
    }
    return formPage(say, isOwner ? say('Votre page est ouverte à tout le monde', 'Your page is open to everyone')
      : say('Cette page est ouverte à tout le monde', 'This page is open to everyone'),
    paragraphs(name) + currentStatus + paragraphs(`<a href="${address}">${address}</a>`) + close +
    paragraphs(isOwner ? say("Seules les personnes que vous avez nommées pourront alors l'ouvrir.", 'Only the people you named will then be able to open it.')
      : say("Seules les personnes nommées par son propriétaire pourront alors l'ouvrir.", 'Only the people named by its owner will then be able to open it.')) +
    // An assistant gives the link with `neutral`.
    (to === 'neutral' ? paragraphs(say("Vous pouvez retourner à votre assistant et lui dire que c'est fait.", 'You can go back to your assistant and say it is done.')) : '') + block);
  }
  if (to === 'private') {
    const kept = say('Les copies déjà faites et les onglets déjà ouverts restent.', 'Copies already made and tabs already open remain.');
    return isOwner
      ? formPage(say, say('Votre page est privée', 'Your page is private'), paragraphs(name,
        `${say("Seules les personnes que vous avez nommées peuvent l'ouvrir.", 'Only the people you named can open it.')} ${kept}`,
        `<a href="?to=neutral">${open}</a>`, `<a href="/p/${artifactId}">${say('Voir ma page', 'View my page')}</a>`) + block)
      : formPage(say, say('Cette page est privée', 'This page is private'), paragraphs(name,
        say("Seules les personnes nommées par son propriétaire peuvent l'ouvrir.", 'Only the people named by its owner can open it.'),
        say("Son propriétaire peut l'ouvrir de nouveau. Pour l'empêcher, bloquez son compte.",
          'Its owner can reopen it. To prevent that, block their account.'), kept) + block);
  }
  return formPage(say, say('Ouvrir cette page à tout le monde ?', 'Open this page to everyone?'), paragraphs(name,
    `${say('Future adresse publique :', 'Future public address:')} ${pages.publicUrl(artifactId, to)}`,
    say("Aujourd'hui, seules les personnes que vous avez nommées peuvent l'ouvrir.", 'Today, only the people you named can open it.'),
    say('Toute personne sur Internet pourra la lire et la copier, sans compte.', 'Anyone on the Internet will be able to read and copy it, without an account.'),
    say("Chaque nouvelle version sera publique dès qu'elle est vérifiée.", 'Each new version will be public once it has been checked.'),
    say('Les commentaires, les noms et les anciennes versions restent invisibles pour les visiteurs.', 'Comments, names and older versions stay hidden from visitors.'),
    say('Vous pourrez la refermer à tout moment. Les copies déjà faites resteront.', 'You can close it at any time. Copies already made will remain.')) +
    button(to, open) + paragraphs(`<a href="/p/${artifactId}">${say('Ne rien changer', 'Change nothing')}</a>`));
}

/** Where the owner opens a page to everyone, or closes it. The session of the browser is the only proof accepted. */
export async function visibilityPage(pages: PublicPages, artifactId: string, { method, search, actor, readOnly, language, json = false }:
  { method: string; search: URLSearchParams; actor: SiteActor | null; readOnly: boolean; language?: string; json?: boolean }) {
  const say = sayFor(language);
  if (json && !actor) return visibilityError(401, 'unauthorized');
  if (json && method !== 'GET' && method !== 'POST') return visibilityError(405, 'method_not_allowed');
  const to = json && method === 'GET' && search.size === 0 ? 'private' : search.get('to');
  const version = search.get('version') ?? '';
  const decision = (to === 'accept' || to === 'refuse') && pageIdPattern.test(version);
  const account = to === 'block' || to === 'unblock' || to === 'lift';
  const known = (decision && search.size === 2) || ((account || to === 'private' || to === 'neutral') &&
    (search.size === 1 || (json && method === 'GET' && search.size === 0)));
  const permitted = known && !(actor && !actor.admin && (decision || account));
  if (!permitted || (method !== 'GET' && method !== 'POST')) {
    if (json) return visibilityError(400, 'invalid_request');
    return formPage(say, say('Ce lien est incomplet ou incorrect', 'This link is incomplete or incorrect'),
      paragraphs(say("Rien n'a changé.", 'Nothing has changed.')), permitted ? 405 : 400);
  }
  // A decision is a click: its answer, and the link after a failure, are the page of the state.
  const here = `/p/${artifactId}/visibility?to=${decision || to === 'lift' ? 'private' : to}`;
  const go = (location: string) => new Response(null, { status: 303, headers: { Location: location } });
  if (!actor) {
    const returnTo = method === 'GET' ? `/p/${artifactId}/visibility?${search}` : here;
    return go(`/auth/login?${new URLSearchParams({ return_to: returnTo })}`);
  }
  if (readOnly && (!json || method === 'POST')) return json ? visibilityError(503, 'pages_read_only') : readOnlyPage(say);
  try {
    if (method === 'POST') {
      if (to === 'accept' || to === 'refuse') await pages.setAccepted(artifactId, version, actor, to === 'accept');
      else if (to === 'block' || to === 'unblock') await pages.setBlocked(artifactId, actor, to === 'block');
      else if (to === 'lift') await pages.liftSuspension(artifactId, actor);
      else await pages.setVisibility(artifactId, actor, to, 'site');
      // The page that follows reads the state again.
      return json ? await visibilityJson(pages, artifactId, actor) : go(here);
    }
    if (json) return await visibilityJson(pages, artifactId, actor);
    if (to === 'accept' || to === 'refuse') return await decisionPage(say, pages, artifactId, actor, to, version);
    if (to === 'lift') return await liftPage(say, pages, artifactId, actor);
    return to === 'block' || to === 'unblock' ? await accountPage(say, pages, artifactId, actor)
      : await statePage(say, pages, artifactId, actor, to === 'neutral' ? to : 'private');
  } catch (cause) {
    if (json) {
      if (cause instanceof AccountRefused) return visibilityError(cause.status, cause.code, {
        ...refusalDetails(cause.refusal), reasons: refusalReasons(cause.refusal), counts: cause.counts, ...(cause.next && { next: cause.next }),
      }, cause.advice.retryAfter);
      if (cause instanceof CheckRefused) return visibilityError(cause.status, cause.code,
        { reasons: cause.reasons, counts: cause.counts, ...(cause.next && { next: cause.next }) });
      if (cause instanceof RequestError) return visibilityError(cause.status, cause.code,
        cause.code === 'limit_exceeded' ? { maxOpenPages: pages.settings.maxOpenPages } : {});
      return visibilityError(503, 'provider_unavailable');
    }
    if (!(cause instanceof RequestError)) return failurePage(say, method === 'POST', here);
    if (cause instanceof AccountRefused) {
      const { refusal, next } = cause;
      if (refusal.code === 'rate_limited' && refusal.limit) {
        const { per, action, uses } = refusal.limit;
        const wait = duration(say, refusal.retryAfterSeconds ?? 0);
        const period = per === 'minute' ? say('une minute', 'one minute') : say('une journée', 'one day');
        const publish = action === 'publish';
        return formPage(say, publish ? say('Trop de publications', 'Too many publications') : say("Trop d'ouvertures", 'Too many openings'),
          paragraphs(publish ? say(`Vous avez publié ${uses} fois en ${period}, c'est la limite. Réessayez dans ${wait}.`,
            `You published ${uses} times in ${period}. That is the limit. Try again in ${wait}.`)
            : say(`Vous avez ouvert ${uses} pages en ${period}, c'est la limite. Réessayez dans ${wait}.`,
              `You opened ${uses} pages in ${period}. That is the limit. Try again in ${wait}.`)), cause.status);
      }
      return formPage(say, suspendedTitle(say), suspensionText(say, refusal, next, pages.settings.contact) + refresh(say, 'private'), cause.status);
    }
    if (cause.code === 'provider_unavailable' && method === 'POST' && to === 'neutral') {
      const page = await pages.look(artifactId, actor, 'private').catch(() => undefined);
      const text = page?.state?.publicReleaseId ? say('La vérification ne répond pas. Les visiteurs voient encore la version précédente. Réessayez plus tard.',
        'The check is not responding. Visitors can still see the previous version. Try again later.')
        : say("La vérification ne répond pas. Rien n'a changé : votre page n'est pas ouverte. Réessayez plus tard.",
          'The check is not responding. Nothing has changed: your page is not open. Try again later.');
      const visible = page?.state?.publicReleaseId
        ? addressLink(pages.publicUrl(artifactId, page.state.visibility)) + closeButton(say) : '';
      return formPage(say, say('Vérification indisponible', 'Check unavailable'), paragraphs(text) +
        button('neutral', say('Réessayer', 'Try again')) + visible, cause.status);
    }
    if (cause.code === 'provider_unavailable') return failurePage(say, method === 'POST', here);
    if (cause instanceof CheckRefused) {
      const page = await pages.look(artifactId, actor, 'private').catch(() => undefined);
      const visible = page?.state?.publicReleaseId
        ? paragraphs(previous(say)) + addressLink(pages.publicUrl(artifactId, page.state.visibility)) + closeButton(say) : '';
      return formPage(say, cannotOpen(say), paragraphs(quotedTitle(say, page?.title ?? null, artifactId)) +
        explained(say, cause.reasons, pages.settings.contact, cause.next) + visible + refresh(say, 'private') +
        paragraphs(`<a href="/p/${artifactId}">${say('Voir ma page', 'View my page')}</a>`), cause.status);
    }
    const [heading, text] = refusal(say, cause.code, actor, pages.settings.maxOpenPages);
    const link = cause.code === 'page_not_found'
      ? `<a href="/auth/login?${new URLSearchParams({ return_to: here, prompt: 'select_account' }).toString().replace('&', '&amp;')}">${say('Changer de compte', 'Switch accounts')}</a>`
      : cause.code === 'limit_exceeded' ? `<a href="/">${say('Voir mes pages', 'See my pages')}</a>` : '';
    return formPage(say, heading, paragraphs(text) + (link ? paragraphs(link) : ''), cause.status);
  }
}
