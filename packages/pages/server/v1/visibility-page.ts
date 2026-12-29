import type { SiteActor } from '../ports.ts';
import { RequestError } from '../router.ts';
import { maxOpenPages, type PublicPages, type Visibility } from './public-pages.ts';

export const visibilityPath = /^\/p\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/visibility$/;
export const visibilityUrl = (site: string, artifactId: string, to: Visibility) => `${site}/p/${artifactId}/visibility?to=${to}`;

const escaped = (text: string) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/** `same-origin`: under `no-referrer`, a browser sends the form with `Origin: null`, which the site refuses. */
export const formPageHeaders = {
  'Content-Type': 'text/html; charset=utf-8', 'Referrer-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};

const html = (heading: string, body: string, status = 200) => new Response(`<!doctype html><html lang="en"><meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1"><title>${heading}</title>
  <main><h1>${heading}</h1>${body}</main></html>`, { status, headers: formPageHeaders });
const button = (to: Visibility, label: string) => `<form method="post" action="?to=${to}"><button>${label}</button></form>`;

const refusals: Record<string, [heading: string, text: string]> = {
  email_not_verified: ['Address not verified', 'Verify the e-mail address of your account, then sign in to Pages again.'],
  not_published: ['Nothing to open yet', 'Publish a version of this page first, then open this address again.'],
  limit_exceeded: ['Too many open pages', `An account can open ${maxOpenPages} pages to everyone. Make one of them private first.`],
};

function refuse(cause: unknown, actor: SiteActor) {
  if (!(cause instanceof RequestError)) {
    return html('Pages cannot answer now', '<p>Open this address again later to see the state of the page.</p>', 503);
  }
  const [heading, text] = refusals[cause.code] ?? ['Page not found',
    `This page does not exist, or belongs to another account. You are signed in as ${escaped(actor.email || actor.name)}.`];
  return html(heading, `<p>${text}</p>`, cause.status);
}

/** Where the owner opens a page to everyone, or closes it. The session of the browser is the only proof accepted. */
export async function visibilityPage(pages: PublicPages, artifactId: string, { method, search, actor, readOnly }:
  { method: string; search: URLSearchParams; actor: SiteActor | null; readOnly: boolean }) {
  const to = search.get('to');
  if ((to !== 'private' && to !== 'neutral') || search.size !== 1) return html('Unknown choice', '<p>Check the address.</p>', 400);
  if (method !== 'GET' && method !== 'POST') return html('Unknown request', '<p>Open this address in a browser.</p>', 405);
  const here = `/p/${artifactId}/visibility?to=${to}`;
  const go = (location: string) => new Response(null, { status: 303, headers: { Location: location } });
  if (!actor) return go(`/auth/login?${new URLSearchParams({ return_to: here })}`);
  if (readOnly) return html('Pages is read-only for now', '<p>Try again later.</p>', 503);
  try {
    if (method === 'POST') {
      await pages.setVisibility(artifactId, actor, to, 'site');
      return go(here);
    }
    const { title, visibility, isOwner } = await pages.look(artifactId, actor, to);
    const name = `<p>Page: <strong>${escaped(title || artifactId)}</strong></p>`;
    const link = (url: string) => `<a href="${url}">${url}</a>`;
    if (to === 'private') {
      const named = 'Only the people named by its owner can open a private page, signed in.';
      return visibility === 'private'
        ? html('This page is private', `${name}<p>${named}</p>${isOwner ? '<p><a href="?to=neutral">Open it to everyone</a></p>' : ''}`)
        : html('Make this page private?', `${name}<p>Everyone can open it now: ${link(pages.publicUrl(artifactId, visibility))}</p>
          <p>${named} Copies kept by visitors remain.</p>${button('private', 'Make private')}`);
    }
    const address = pages.publicUrl(artifactId, to);
    return visibility === to
      ? html('Everyone can open this page', `${name}<p>Public address: ${link(address)}</p>
        <p>Every later version is public at once.</p>${button('private', 'Make private')}`)
      : html('Open this page to everyone?', `${name}<p>It is ${visibility} now. Its public address will be <code>${address}</code></p>
        <p>Everyone on the Internet can read and copy it, without an account.</p><p>Every later version is public at once.</p>
        ${button(to, 'Open to everyone')}<p>You can make it private again here at any time.</p>`);
  } catch (cause) {
    return refuse(cause, actor);
  }
}
