import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import type { CommentsPorts } from '../comments/comments.ts';
import { pageResource } from '../comments/validate-d12.ts';
import type { SiteActor } from '../ports.ts';
import { type PagesReaderOptions, type createPagesReader } from './reader.ts';
import { principalOf } from './sharing.ts';

export function createArtifactCommentsAuthority({ pool, storageScopeId, directory }: PagesReaderOptions,
  reader: ReturnType<typeof createPagesReader>) {
  const current = new AsyncLocalStorage<{ principal: string; actor: SiteActor; pageId: string;
    releaseId: string; resource: ReturnType<typeof pageResource>; active: boolean; trusted: boolean }>();

  // trusted: MCP publisher read path (no browser session, no reader consent). Only the
  // artifact owner passes; select() still applies directory approval, ACL and release state.
  async function access(actor: SiteActor, pageId: string, releaseId?: string, trusted = false) {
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
    const consented = trusted || (await reader.evaluateGate(pageId, principal)).allowed;
    // Trusted reads never write: no comment, revise or archive capability without a browser session.
    let canComment = !trusted && selection.acl.ownerId === principal;
    if (!trusted && !canComment && consented) {
      const role = await pool.query(
        "SELECT 1 FROM pages_app.access_roles WHERE artifact_id=$1 AND principal_id=$2 AND role='commenter'",
        [pageId, principal]);
      canComment = role.rows.length === 1;
    }
    return { consented, canComment, selection };
  }

  async function fresh(principal: string) {
    const page = current.getStore();
    if (!page?.active || page.principal !== principal) return;
    const verdict = await access(page.actor, page.pageId, page.releaseId, page.trusted);
    if (verdict?.consented) return { verdict, page };
  }

  return {
    capabilities: {
      async check(principal, capability, targets) {
        const result = await fresh(principal);
        return !!result && targets.length > 0 && targets.every((target) => isDeepStrictEqual(target, result.page.resource)) &&
          (capability === 'read' || (result.verdict.canComment && (capability === 'comment' || capability === 'revise' ||
            // Issue #1141: thread close/reopen for page participants (owner, commenters).
            capability === 'shared-archive' || capability === 'shared-restore' || capability === 'personal-archive')));
      },
    } satisfies CommentsPorts['capabilities'],
    resolver: {
      async resolve(principal, target) {
        const result = await fresh(principal);
        return result && isDeepStrictEqual(target, result.page.resource) ? 'exact' : 'unavailable';
      },
    } satisfies CommentsPorts['resolver'],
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
    open: (actor: SiteActor, pageId: string, requestedRelease?: string) => open(actor, pageId, requestedRelease, false),
    // Read-only page context for the artifact owner (MCP publisher read path).
    openTrusted: (actor: SiteActor, pageId: string) => open(actor, pageId, undefined, true),
  };

  async function open(actor: SiteActor, pageId: string, requestedRelease: string | undefined, trusted: boolean) {
    const verdict = await access(actor, pageId, requestedRelease, trusted);
    if (!verdict) return null;
    const { selection, consented, canComment } = verdict;
    const ctx = { scope: { tenantId: storageScopeId, workspaceId: `personal:${selection.acl.ownerId}` },
      pageId, releaseId: selection.releaseId };
    const resource = pageResource(ctx);
    const principal = principalOf(actor);
    return { ...ctx, resource, principal, consented, canComment,
      withContext: async <T>(run: () => Promise<T>) => {
        const request = { principal, actor, pageId, releaseId: selection.releaseId, resource, active: consented, trusted };
        try { return await current.run(request, run); } finally { request.active = false; }
      },
    };
  }
}
