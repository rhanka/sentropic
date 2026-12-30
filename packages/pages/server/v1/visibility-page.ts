import { pageIdPattern } from '../../shell/svelte/host.ts';
import type { SiteActor } from '../ports.ts';
import { RequestError } from '../request-error.ts';
import { plainScreen, reportUrl, type PlainAction } from './plain-screens.ts';
import type { Refusal } from './public-checks.ts';
import { AccountRefused, CheckRefused, pageVisibility, type PublicPages, type Visibility, windowState } from './public-pages.ts';
import { isReasonCode, type Reason } from './public-rules.ts';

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
  const { visibility, state, isOwner, blocked, currentCheck, checkedReleaseId, account, causedSuspension, openEligibility } =
    await pages.look(artifactId, actor, 'private', true);
  const refused = currentCheck?.verdict === 'refused' || currentCheck?.verdict === 'bad';
  const publicReleaseId = state?.publicReleaseId ?? null;
  const contact = pages.settings.contact;
  const access = blocked ? pageVisibility('private') : pageVisibility(visibility, state, currentCheck?.verdict);
  const ownerAccount = isOwner && !blocked ? account : undefined;
  const pageReasons = blocked ? [] : state?.reasons ?? (refused ? currentCheck?.reasons : undefined) ?? [];
  return Response.json({
    ...access, state: ownerAccount?.suspension ? 'suspended' : windowState(access.publicState),
    ...(access.publicState === 'refused' && pageReasons.some(({ code }) => code === 'administrator') && { publicClosed: true }),
    publicReleaseId, checkedReleaseId, isOwner, blocked,
    publicUrl: pages.publicUrl(artifactId, visibility === 'private' || blocked ? 'neutral' : visibility),
    reasons: ownerAccount?.suspension ? refusalReasons(ownerAccount.suspension) : pageReasons,
    ...(ownerAccount?.suspension && { pageReasons }),
    counts: Boolean(ownerAccount && currentCheck?.verdict === 'bad'),
    causedSuspension: isOwner && actor.admin && causedSuspension,
    ...(isOwner && openEligibility && { openEligibility }),
    ...(isOwner && openEligibility === 'limit_exceeded' && { maxOpenPages: pages.settings.maxOpenPages }),
    ...(ownerAccount && { next: ownerAccount.next }),
    ...(ownerAccount?.suspension && { suspension: refusalDetails(ownerAccount.suspension) }),
    ...(contact && { contact, reportUrl: reportUrl(contact, artifactId) }),
  }, { headers: jsonHeaders });
}

const refusalReasons = (refusal: Refusal): Reason[] => refusal.reasons.flatMap(({ code, path, line, maxMiB, detail }) =>
  isReasonCode(code) ? [{ code,
    ...(typeof path === 'string' && { path }), ...(typeof line === 'number' && { line }),
    ...(typeof maxMiB === 'number' && { maxMiB }), ...(detail === 'markup_limit' && { detail }) }] : []);
const refusalDetails = ({ code, retryAt, retryAfterSeconds, limit }: Refusal) => ({ code, retryAt, retryAfterSeconds, ...(limit && { limit }) });

type Decision = 'accept' | 'refuse';
type Review = NonNullable<Awaited<ReturnType<PublicPages['look']>>['review']>;
const decisionTarget = (to: Decision, releaseId: string) => `?${new URLSearchParams({ to, version: releaseId })}`;
const refusedVersion = ({ verdict }: Review) => verdict === 'refused' || verdict === 'bad';
const cancel: PlainAction = { code: 'cancel', href: '?to=private' };
/** An administrator may have no access to the page itself. */
const leave = (artifactId: string, isOwner = true): PlainAction =>
  isOwner ? { code: 'cancel', href: `/p/${artifactId}` } : { code: 'my_pages', href: '/' };
const close: PlainAction = { code: 'close', post: '?to=private' };
const refresh = (to: Visibility): PlainAction => ({ code: 'refresh', href: `?to=${to}` });
const view = (href: string): PlainAction => ({ code: 'view', href });

/** For an administrator: blocks or unblocks the account that owns the page. */
async function accountPage(language: string | undefined, pages: PublicPages, artifactId: string, actor: SiteActor, to: 'block' | 'unblock') {
  const { title, blocked } = await pages.lookAtOwner(artifactId, actor);
  // Already done: the state, never the opposite question.
  if (blocked === (to === 'block')) return statePage(language, pages, artifactId, actor, 'private');
  return plainScreen(language, to, { title, fallbackTitle: artifactId, actions: [{ code: to, post: `?to=${to}` }, cancel] });
}

async function decisionPage(language: string | undefined, pages: PublicPages, artifactId: string, actor: SiteActor, to: Decision, version: string) {
  const { title, visibility, blocked, review, account } = await pages.look(artifactId, actor, 'private');
  if (blocked || !review?.verdict || review.releaseId !== version || refusedVersion(review) !== (to === 'accept') || (to === 'refuse' && visibility === 'private')) {
    throw new RequestError(404, 'page_not_found');
  }
  const publicAcceptance = to === 'accept' && visibility !== 'private';
  return plainScreen(language, to, { title, fallbackTitle: artifactId, reason: review.reasons[0], publicAcceptance,
    address: publicAcceptance ? pages.publicUrl(artifactId, visibility) : undefined, refusalSuspends: to === 'refuse' && Boolean(account),
    actions: [{ code: to, post: decisionTarget(to, version) }, cancel] });
}

async function liftPage(language: string | undefined, pages: PublicPages, artifactId: string, actor: SiteActor) {
  const { title, account } = await pages.look(artifactId, actor, 'private');
  if (!actor.emailVerified || account?.suspension?.code !== 'administrator_required') throw new RequestError(404, 'page_not_found');
  return plainScreen(language, 'lift', { title, fallbackTitle: artifactId, actions: [{ code: 'lift', post: '?to=lift' }, cancel] });
}

/** The page follows the state read from the database. `to` only matters while the page is private. */
async function statePage(language: string | undefined, pages: PublicPages, artifactId: string, actor: SiteActor, to: 'private' | 'neutral') {
  const { title, visibility, isOwner, blocked, state, review, currentCheck, account } = await pages.look(artifactId, actor, to);
  const page = { title, fallbackTitle: artifactId };
  if (blocked) return plainScreen(language, 'blocked', { ...page, actions: [{ code: 'unblock', href: '?to=unblock' }] });

  const isOpen = visibility !== 'private';
  const moderation: PlainAction[] = [];
  if (review?.verdict && (refusedVersion(review) || isOpen)) {
    const code = refusedVersion(review) ? 'accept' : 'refuse';
    moderation.push({ code, href: decisionTarget(code, review.releaseId) });
  }
  if (actor.admin && actor.emailVerified && !isOwner) moderation.push({ code: 'block', href: '?to=block' });

  const address = state?.publicReleaseId ? pages.publicUrl(artifactId, state.visibility) : undefined;
  const releases = address ? [view(address)] : [];
  const previous = Boolean(address && state?.publicState !== 'open');
  const reviewReason = review && !isOpen && refusedVersion(review) ? review.reasons[0] : undefined;
  if (account?.suspension) {
    const { suspension } = account;
    const actions = [...releases, refresh(to), isOpen ? close : leave(artifactId, isOwner), ...moderation];
    if (actor.admin && actor.emailVerified) actions.push(suspension.code === 'administrator_required'
      ? { code: 'lift', href: '?to=lift' } : { code: 'lift', post: '?to=lift' });
    return plainScreen(language, 'suspended', { ...page, address, previous, actions,
      reason: refusalReasons(suspension)[0] ?? reviewReason, retryAfterSeconds: suspension.retryAfterSeconds,
      administratorRequired: suspension.retryAfterSeconds === null });
  }
  if (visibility === 'private' && (currentCheck?.verdict === 'bad' || currentCheck?.verdict === 'refused')) {
    return plainScreen(language, 'refused', { ...page, reason: currentCheck.reasons[0] ?? reviewReason,
      administratorRequired: currentCheck.reasons.some(({ code }) => code === 'administrator'),
      actions: [refresh(to), leave(artifactId, isOwner), ...moderation] });
  }
  if (visibility !== 'private') {
    if (state?.publicState !== 'open') {
      const refused = state?.publicState === 'refused';
      return plainScreen(language, refused ? 'refused' : 'checking', { ...page, previous, address,
        reason: refused ? state.reasons[0] : undefined,
        administratorRequired: refused && state.reasons.some(({ code }) => code === 'administrator'),
        actions: [...releases, refresh(to), close, ...moderation] });
    }
    const publicUrl = address ?? pages.publicUrl(artifactId, visibility);
    return plainScreen(language, 'open', { ...page, address: publicUrl, actions: [view(publicUrl), close, ...moderation] });
  }
  if (to === 'private') {
    const publish: PlainAction = { code: 'publish', href: '?to=neutral' };
    return plainScreen(language, 'closed', { ...page, reason: reviewReason, actions: [...(isOwner ? [publish] : []), ...moderation] });
  }
  return plainScreen(language, 'question', { ...page, address: pages.publicUrl(artifactId, to),
    actions: [{ code: 'publish', post: `?to=${to}` }, leave(artifactId)] });
}

/** Where the owner opens a page to everyone, or closes it. The session of the browser is the only proof accepted. */
export async function visibilityPage(pages: PublicPages, artifactId: string, { method, search, actor, readOnly, language, json = false }:
  { method: string; search: URLSearchParams; actor: SiteActor | null; readOnly: boolean; language?: string; json?: boolean }) {
  if (json && !actor) return visibilityError(401, 'unauthorized');
  if (json && method !== 'GET' && method !== 'POST') return visibilityError(405, 'method_not_allowed');
  const to = method === 'GET' && search.size === 0 ? 'private' : search.get('to');
  const version = search.get('version') ?? '';
  const decision = (to === 'accept' || to === 'refuse') && pageIdPattern.test(version);
  const account = to === 'block' || to === 'unblock' || to === 'lift';
  const known = (decision && search.size === 2) || ((account || to === 'private' || to === 'neutral') &&
    (search.size === 1 || (method === 'GET' && search.size === 0)));
  const permitted = known && !(actor && !actor.admin && (decision || account));
  if (!permitted || (method !== 'GET' && method !== 'POST')) {
    if (json) return visibilityError(400, 'invalid_request');
    return plainScreen(language, 'invalid_request', {}, permitted ? 405 : 400);
  }
  // A decision is a click: its answer, and the link after a failure, are the page of the state.
  const here = `/p/${artifactId}/visibility?to=${decision || account ? 'private' : to}`;
  const go = (location: string) => new Response(null, { status: 303, headers: { Location: location } });
  if (!actor) {
    const returnTo = method === 'GET' && search.size ? `/p/${artifactId}/visibility?${search}` : here;
    return go(`/auth/login?${new URLSearchParams({ return_to: returnTo })}`);
  }
  if (readOnly && (!json || method === 'POST')) return json ? visibilityError(503, 'pages_read_only') : plainScreen(language, 'pages_read_only', {}, 503);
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
    if (to === 'accept' || to === 'refuse') return await decisionPage(language, pages, artifactId, actor, to, version);
    if (to === 'lift') return await liftPage(language, pages, artifactId, actor);
    return to === 'block' || to === 'unblock' ? await accountPage(language, pages, artifactId, actor, to)
      : await statePage(language, pages, artifactId, actor, to === 'neutral' ? to : 'private');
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
    const failed = () => plainScreen(language, method === 'POST' ? 'not_confirmed' : 'unreadable',
      { actions: [{ code: 'refresh', href: here }] }, 503);
    if (!(cause instanceof RequestError)) return failed();
    if (cause instanceof AccountRefused) {
      const { refusal } = cause;
      if (refusal.code === 'rate_limited' && refusal.limit) {
        return plainScreen(language, 'rate_limited', { retryAfterSeconds: refusal.retryAfterSeconds, actions: [leave(artifactId)] }, cause.status);
      }
      return plainScreen(language, 'suspended', { reason: refusalReasons(refusal)[0], retryAfterSeconds: refusal.retryAfterSeconds,
        administratorRequired: refusal.retryAfterSeconds === null, actions: [refresh('private'), leave(artifactId)] }, cause.status);
    }
    if ((cause.code === 'provider_unavailable' && method === 'POST' && to === 'neutral') || cause instanceof CheckRefused) {
      const page = await pages.look(artifactId, actor, 'private').catch(() => undefined);
      const address = page?.state?.publicReleaseId ? pages.publicUrl(artifactId, page.state.visibility) : undefined;
      const visible = address ? [view(address), close] : [];
      const values = { title: page?.title, fallbackTitle: artifactId, address, previous: Boolean(address) };
      if (cause.code === 'provider_unavailable') {
        return plainScreen(language, 'provider_unavailable', { ...values, actions: [{ code: 'retry', post: '?to=neutral' }, ...visible] }, cause.status);
      }
      if (cause instanceof CheckRefused) return plainScreen(language, 'refused', { ...values, reason: cause.reasons[0],
        administratorRequired: cause.reasons.some(({ code }) => code === 'administrator'),
        actions: [...visible, refresh('private'), ...(address ? [] : [leave(artifactId)])] }, cause.status);
    }
    switch (cause.code) {
      case 'provider_unavailable': return failed();
      case 'email_not_verified':
      case 'not_published':
      case 'own_account': return plainScreen(language, cause.code, {}, cause.status);
      case 'limit_exceeded': return plainScreen(language, cause.code, { maxOpenPages: pages.settings.maxOpenPages,
        actions: [{ code: 'my_pages', href: '/' }] }, cause.status);
      default: return plainScreen(language, 'page_not_found', { actions: cause.code === 'page_not_found'
        ? [{ code: 'switch', href: `/auth/login?${new URLSearchParams({ return_to: here, prompt: 'select_account' })}` }] : [] }, cause.status);
    }
  }
}
