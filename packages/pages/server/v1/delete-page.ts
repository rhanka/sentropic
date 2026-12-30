import { userKeyFor } from '../adapters/s3.ts';
import type { SiteActor } from '../ports.ts';
import type { DeleteConfirmation } from './delete-confirmation.ts';
import { plainScreen } from './plain-screens.ts';

/** Where the owner confirms a deletion in a browser. The caller asks for the deletion again afterwards. */
export async function deletePage(confirmation: Pick<DeleteConfirmation, 'read' | 'approve'>, ref: string,
  { method, path, actor, readOnly, language }: { method: 'GET' | 'POST'; path: string; actor: SiteActor | null;
    readOnly: boolean; language: string | null }) {
  // A link, not a redirect: an account whose address is not verified comes back here without a session.
  if (!actor) {
    return plainScreen(language, 'delete_sign_in',
      { actions: [{ code: 'sign_in', href: `/auth/login?${new URLSearchParams({ return_to: path })}` }] }, 401);
  }
  if (readOnly) return plainScreen(language, 'pages_read_only', {}, 503);
  const actorId = userKeyFor(actor.iss, actor.sub);
  try {
    if (method === 'POST' && await confirmation.approve(ref, actorId)) {
      // The page that follows reads the state again.
      return new Response(null, { status: 303, headers: { Location: path } });
    }
    const challenge = method === 'GET' ? await confirmation.read(ref, actorId) : undefined;
    if (!challenge) return plainScreen(language, 'delete_invalid', {}, 404);
    const page = { title: challenge.title, artifactId: challenge.artifactId };
    return challenge.approved
      ? plainScreen(language, 'delete_approved', page)
      : plainScreen(language, 'delete', { ...page, actions: [{ code: 'delete', post: null }, { code: 'cancel', href: '/' }] });
  } catch {
    return plainScreen(language, method === 'POST' ? 'not_confirmed' : 'unreadable',
      { actions: [{ code: 'refresh', href: path }] }, 503);
  }
}
