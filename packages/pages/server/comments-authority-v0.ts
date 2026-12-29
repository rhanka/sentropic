// TEMPORARY (M2a): Pages v0 request authority. Owner: stp-apps. Expires 2027-01-06 (CPr2).
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { userKeyFor } from './adapters/s3.ts';
import type { createPageAccess } from './adapters/sharing-s3.ts';
import type { CommentsPorts } from './comments/comments.ts';
import { pageResource } from './comments/validate-d12.ts';
import type { PageMetadata, PageStorePort, SiteActor } from './ports.ts';

// TEMPORARY (M2a): bind the verified actor and v0 page once per request.
export function createV0CommentsAuthority(
  tenantId: 'pages-preprod' | 'pages-prod',
  pages: Pick<PageStorePort, 'getPage'>,
  access: Pick<ReturnType<typeof createPageAccess>, 'readerRole' | 'commentLabels'>,
  hasConsent: (page: PageMetadata, actor: SiteActor) => Promise<boolean>,
) {
  type RequestPage = { principal: string; owner: string; role: 'owner' | 'admin' | 'commenter' | 'viewer';
    resource: ReturnType<typeof pageResource>; canComment: boolean; active: boolean };
  const current = new AsyncLocalStorage<RequestPage>();

  // TEMPORARY (M2a): resolve authority only for the current consented principal.
  function pageFor(principal: string) {
    const page = current.getStore();
    return page?.active && page.principal === principal ? page : undefined;
  }

  return {
    capabilities: {
      // TEMPORARY (M2a): the role governs capabilities on this exact page.
      async check(principal, capability, targets) {
        const page = pageFor(principal);
        return !!page && targets.length > 0 && targets.every((target) => isDeepStrictEqual(target, page.resource)) &&
          (capability === 'read' || (page.canComment && (capability === 'comment' || capability === 'revise')));
      },
    } satisfies CommentsPorts['capabilities'],
    resolver: {
      // TEMPORARY (M2a): same-owner sibling pages remain distinct targets.
      async resolve(principal, target) {
        const page = pageFor(principal);
        return page && isDeepStrictEqual(target, page.resource) ? 'exact' : 'unavailable';
      },
    } satisfies CommentsPorts['resolver'],
    // TEMPORARY (M2a): resolve names only for the consented page.
    async labels(pageId: string, principals: ReadonlySet<string>) {
      const page = current.getStore();
      return page?.active && page.resource.id === pageId ? access.commentLabels(pageId, page.owner, principals) : {};
    },
    // TEMPORARY (M2a): apply owner, admin, then bound share precedence.
    async open(actor: SiteActor, pageId: string) {
      const page = await pages.getPage(pageId);
      if (!page || page.id !== pageId) return null;
      const owner = userKeyFor(page.ownerIss, page.ownerSub);
      const principal = userKeyFor(actor.iss, actor.sub);
      const role = owner === principal ? 'owner' : actor.admin ? 'admin' : await access.readerRole(pageId, actor);
      if (!role) return null;
      const context = { scope: { tenantId, workspaceId: `personal:${owner}` }, pageId, releaseId: page.releaseId };
      const consented = await hasConsent(page, actor);
      const resource = pageResource(context);
      const canComment = role === 'owner' || role === 'commenter';
      // Only a browser opening with a session may share a generation; the digest never leaves this process.
      const shareId = actor.sessionId ? createHash('sha256')
        .update(JSON.stringify(['share-v1', principal, actor.sessionId, page.releaseId, role, consented, canComment]))
        .digest('hex') : undefined;
      return { ...context, resource, principal, role, consented, canComment, ...(shareId && { shareId }),
        // TEMPORARY (M2a): carry this request's authority through its async work.
        withContext: async <T>(run: () => Promise<T>) => {
          const request: RequestPage = { principal, owner, role, resource, canComment, active: consented };
          try { return await current.run(request, run); } finally { request.active = false; }
        },
      };
    },
  };
}
