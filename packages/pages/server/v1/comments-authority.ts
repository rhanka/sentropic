import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { CommentsPorts } from '../comments/comments.ts';
import { pageResource } from '../comments/validate-d12.ts';
import type { SiteActor } from '../ports.ts';
import { pageDisplayTitle, type PagesReaderOptions, type createPagesReader } from './reader.ts';
import { principalOf } from './sharing.ts';

/** MCP path of the page owner: no browser session, no reader consent. It reads, and writes only when asked to.
 * `principal` is the follow reading: the stored owner account alone, reads only, no actor at all. */
type Trust = false | 'read' | 'write' | 'principal';

export function createArtifactCommentsAuthority({ pool, storageScopeId, directory }: PagesReaderOptions,
  reader: ReturnType<typeof createPagesReader>) {
  const current = new AsyncLocalStorage<{ principal: string; actor: SiteActor | null; pageId: string;
    releaseId: string; resource: ReturnType<typeof pageResource>; active: boolean; trusted: Trust }>();

  // One read of the store asks for the rights of the same person again for each record, twice, inside a transaction of
  // two seconds: with a few threads and some load it ran out of time. One read decides once, its last
  // check included. The slot belongs to that read alone (page.oneRead): its retry, the next request, another person and
  // every write ask again.
  const oneRead = new AsyncLocalStorage<{ verdict?: ReturnType<typeof access> }>();

  // trusted: MCP publisher read path (no browser session, no reader consent). Only the
  // artifact owner passes; select() still applies directory approval, ACL and release state.
  async function access(actor: SiteActor, pageId: string, releaseId?: string, trusted: Trust = false) {
    // Browser path: a verified email and a live session. The trusted (MCP) path cannot require
    // emailVerified: IdP access tokens carry no email_verified claim (only the id_token does), so
    // mcp-auth maps it to false. There the signed token sub is the proof: the principal must own
    // the artifact (checked below) and pass directory approval (applied by select()).
    if (!trusted && (!actor.emailVerified || !actor.sessionId || !await reader.sessions.active(actor.sessionId, actor))) return;
    const principal = principalOf(actor);
    const selection = await reader.select(releaseId ?? pageId, principal);
    if (selection?.artifactId !== pageId || (releaseId && selection.releaseId !== releaseId)) return;
    // Trusted reads are owner-only: no session, no consent, but the owner check lives here, not in the caller.
    if (trusted && selection.acl.ownerId !== principal) return;
    const consented = !!trusted || (await reader.evaluateGate(pageId, principal)).allowed;
    // Trusted reads never write: no comment, revise or archive capability without a browser session,
    // unless the caller opened the page to write (the MCP write tools, behind the write scope).
    let canComment = trusted !== 'read' && trusted !== 'principal' && selection.acl.ownerId === principal;
    if (!trusted && !canComment && consented) {
      const role = await pool.query(
        "SELECT 1 FROM pages_app.access_roles WHERE artifact_id=$1 AND principal_id=$2 AND role='commenter'",
        [pageId, principal]);
      canComment = role.rows.length === 1;
    }
    // Administrators may delete any comment of a page they read (PLAN-pages-v0.md); MCP actors are never administrators.
    return { consented, canComment, canModerate: !trusted && actor.admin, selection };
  }

  async function fresh(principal: string) {
    const page = current.getStore();
    if (!page?.active || page.principal !== principal) return;
    const ask = () => page.actor === null
      ? accessPrincipal(page.principal, page.pageId, page.releaseId)
      : access(page.actor, page.pageId, page.releaseId, page.trusted);
    const read = oneRead.getStore();
    const verdict = await (read ? read.verdict ??= ask() : ask());
    if (verdict?.consented) return { verdict, page };
  }

  return {
    capabilities: {
      async check(principal, capability, targets) {
        const result = await fresh(principal);
        return !!result && targets.length > 0 && targets.every((target) => isDeepStrictEqual(target, result.page.resource)) &&
          (capability === 'read' || (capability === 'tombstone' && result.verdict.canModerate) || (result.verdict.canComment && (capability === 'comment' || capability === 'revise' ||
            // Issue #1141: thread close/reopen for page participants (owner, commenters).
            capability === 'shared-archive' || capability === 'shared-restore' || capability === 'personal-archive' ||
            // Whose comment it is: the authorship port below.
            capability === 'tombstone')));
      },
    } satisfies CommentsPorts['capabilities'],
    resolver: {
      async resolve(principal, target) {
        const result = await fresh(principal);
        return result && isDeepStrictEqual(target, result.page.resource) ? 'exact' : 'unavailable';
      },
    } satisfies CommentsPorts['resolver'],
    authorship: {
      // Threads are closed and reopened by any participant; a comment is deleted by its author or an administrator.
      async check({ principal, author, objectKind, action }) {
        if (action !== 'tombstone') return true;
        const result = await fresh(principal);
        return objectKind === 'comment' && !!result && (author === principal || result.verdict.canModerate);
      },
    } satisfies CommentsPorts['authorship'],
    async labels(pageId: string, principals: ReadonlySet<string>) {
      const page = current.getStore();
      if (!page?.active || page.pageId !== pageId) return {};
      const result = await fresh(page.principal);
      if (!result) return {};
      const acl = result.verdict.selection.acl;
      const allowed = new Set([acl.ownerId, ...acl.grants.map((grant) => grant.principalId)]);
      const selected = [...principals].filter((principal) => allowed.has(principal)).slice(0, 100);
      const people = await Promise.all(selected.map(async (principal) =>
        [principal, (await directory.describePrincipal(storageScopeId, principal))?.displayName ?? 'Membre'] as const));
      return Object.fromEntries(people);
    },
    async describe(pageId: string, releaseIds: ReadonlySet<string>) {
      const page = current.getStore();
      if (!page?.active || page.pageId !== pageId) return null;
      const result = await fresh(page.principal);
      if (!result) return null;
      const [{ rows: [artifact] }, { rows: releases }] = await Promise.all([
        pool.query<{ title: string | null; display_title: string | null; release_id: string | null }>(
          `SELECT a.metadata->>'title' AS title, i.display_title, c.release_id FROM artifacts.artifacts a
             LEFT JOIN artifacts.artifact_current c ON c.artifact_id=a.id
             LEFT JOIN pages_app.v0_imports i
               ON i.artifact_id=a.id AND i.storage_scope_id=a.storage_scope_id AND a.binding_name='v0/' || a.id::text
           WHERE a.id=$1 AND a.storage_scope_id=$2`, [pageId, storageScopeId]),
        pool.query<{ id: string; created_at: Date }>(
          'SELECT id, created_at FROM artifacts.releases WHERE artifact_id=$1 AND id::text = ANY($2::text[])', [pageId, [...releaseIds]]),
      ]);
      if (!artifact) return null;
      return { title: pageDisplayTitle(artifact.title ?? '', artifact.display_title) ?? '', currentVersion: artifact.release_id ?? '',
        versions: new Map(releases.map(({ id, created_at }) => [id, created_at.toISOString()])) };
    },
    readCommentHtml: reader.readCommentHtml,
    async currentCommentRelease(actor: SiteActor, pageId: string) {
      return (await access(actor, pageId, undefined, 'write'))?.selection.releaseId;
    },
    open: (actor: SiteActor, pageId: string, requestedRelease?: string) => open(actor, pageId, requestedRelease, false),
    // Page context for the artifact owner through MCP: read-only unless the tool writes.
    openTrusted: (actor: SiteActor, pageId: string, write = false) => open(actor, pageId, undefined, write ? 'write' : 'read'),
    // The follow reading: no sign-in to rebuild (the stored row holds only a hash), so the
    // account is taken as an explicit value and checked again at every fresh check.
    openAsPrincipal: (principal: string, pageId: string) => openPrincipal(principal, pageId),
  };

  async function accessPrincipal(principal: string, pageId: string, releaseId?: string) {
    const selection = await reader.select(releaseId ?? pageId, principal);
    if (selection?.artifactId !== pageId || (releaseId && selection.releaseId !== releaseId)) return;
    if (selection.acl.ownerId !== principal) return;
    return { consented: true, canComment: false, canModerate: false, selection };
  }

  async function openPrincipal(principal: string, pageId: string) {
    const verdict = await accessPrincipal(principal, pageId);
    return verdict ? pageOf(principal, null, pageId, verdict, 'principal') : null;
  }

  async function open(actor: SiteActor, pageId: string, requestedRelease: string | undefined, trusted: Trust) {
    const verdict = await access(actor, pageId, requestedRelease, trusted);
    return verdict ? pageOf(principalOf(actor), actor, pageId, verdict, trusted) : null;
  }

  function pageOf(principal: string, actor: SiteActor | null, pageId: string,
    { selection, consented, canComment, canModerate }: NonNullable<Awaited<ReturnType<typeof access>>>, trusted: Trust) {
    const ctx = { scope: { tenantId: storageScopeId, workspaceId: `personal:${selection.acl.ownerId}` },
      pageId, releaseId: selection.releaseId };
    const resource = pageResource(ctx);
    // Only a browser opening may share a generation: the digest binds principal, session, release,
    // trust and rights, and never leaves this process. Trusted and principal openings get none.
    const shareId = !trusted && actor?.sessionId ? createHash('sha256')
      .update(JSON.stringify(['share-v1', principal, actor.sessionId, selection.releaseId, String(trusted), consented, canComment, canModerate]))
      .digest('hex') : undefined;
    return { ...ctx, resource, principal, consented, canComment, canModerate, ...(shareId && { shareId }),
      oneRead: <T>(run: () => Promise<T>) => oneRead.run({}, run),
      withContext: async <T>(run: () => Promise<T>) => {
        const request = { principal, actor, pageId, releaseId: selection.releaseId, resource, active: consented, trusted };
        try { return await current.run(request, run); } finally { request.active = false; }
      },
    };
  }
}
