import type { CanonicalReadPage, CommandCapability, ResourceRef } from '@sentropic/comments';
import type { PgInstalledContext } from '../storage/postgres/installed-contracts.js';
import { assertCommentsAuthority } from './authority.js';
import type { CommentsServiceOptions } from './lifecycle-contracts.js';
import { executeCommentsListByResource, executeCommentsListThreadComments, executeCommentsRead, executeCommentsTargets } from './read-command.js';
import type { CommentsListByResourceRequest, CommentsListingPage } from './read-command.js';
import { canonicalJson } from '@sentropic/comments';

interface BulkThreadListing {
  readonly threadId: string;
  comments: CommentsListingPage | null;
  lifecycle: Pick<CanonicalReadPage, 'records' | 'nextCursor'> | null;
}

export interface CommentsBulkListingPage extends CommentsListingPage {
  readonly threads: readonly BulkThreadListing[];
}

export const executeCommentsBulkListing = async (
  ports: CommentsServiceOptions,
  context: PgInstalledContext,
  supplied: unknown,
): Promise<CommentsBulkListingPage> => {
  const input = supplied as CommentsListByResourceRequest;
  // Consult the ports again in the final authority phase.
  const capabilities = new Map<string, ReturnType<typeof ports.capabilities.check>>();
  const resources = new Map<string, ReturnType<typeof ports.resolver.resolve>>();
  const options: CommentsServiceOptions = {
    ...ports,
    capabilities: { check: (principal: string, capability: CommandCapability, targets: readonly ResourceRef[]) => {
      const key = canonicalJson([principal, capability, targets]);
      if (!capabilities.has(key)) capabilities.set(key, Promise.resolve(ports.capabilities.check(principal, capability, targets)));
      return capabilities.get(key)!;
    } },
    resolver: { resolve: (principal, target) => {
      const key = canonicalJson([principal, target]);
      if (!resources.has(key)) resources.set(key, Promise.resolve(ports.resolver.resolve(principal, target)));
      return resources.get(key)!;
    } },
  };
  context.revalidate(async () => { capabilities.clear(); resources.clear(); });
  const listing = await executeCommentsListByResource(options, context, input);
  const ids = listing.records.flatMap((record) => record.kind === 'thread-structure-revision' ? [record.threadId] : []);
  const reads = ids.map(async (threadId) => {
    const thread: BulkThreadListing = { threadId, comments: null, lifecycle: null };
    const read = async <T>(operation: (child: PgInstalledContext) => Promise<T>) => {
      const checks: (() => Promise<void>)[] = [];
      try {
        const value = await operation({ ...context, revalidate: (check) => checks.push(check) });
        return { value, checks };
      } catch {
        return null;
      }
    };
    const { scope } = input;
    const [comments, lifecycle] = await Promise.all([
      read((child) => executeCommentsListThreadComments(options, child, { scope, threadId, page: { limit: 8, cursor: null } })),
      read(async (child) => {
        const targets = await executeCommentsTargets(options, child, {
          scope, selection: { kind: 'thread-structure-revisions', threadId }, capability: 'read',
        });
        await assertCommentsAuthority(options, child.grant, 'read', targets);
        const page = await executeCommentsRead(options, child, {
          scope, selection: { kind: 'lifecycle-events', objectKind: 'thread', objectId: threadId },
          page: { limit: 16, cursor: null },
        });
        if (page && !('records' in page)) throw new Error('expected a comments lifecycle page');
        return page ?? { records: [], nextCursor: null };
      }),
    ]);
    thread.comments = comments?.value ?? null;
    thread.lifecycle = lifecycle?.value ?? null;
    return { thread, comments, lifecycle };
  });
  const threads = await Promise.all(reads);
  let finalized = false;
  context.revalidate(async () => {
    // The installed reader copies the page after the first pass. Any later
    // refusal for a part that was returned must abort the enclosing transaction.
    await Promise.all(threads.map(async ({ thread, comments, lifecycle }) => {
      const revalidate = async (part: 'comments' | 'lifecycle', checks: readonly (() => Promise<void>)[]) => {
        if (thread[part] === null) return;
        const results = await Promise.allSettled(checks.map((check) => check()));
        const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
        if (!failure) return;
        if (finalized) throw failure.reason;
        thread[part] = null;
      };
      await Promise.all([revalidate('comments', comments?.checks ?? []), revalidate('lifecycle', lifecycle?.checks ?? [])]);
    }));
    finalized = true;
  });
  return { ...listing, threads: threads.map(({ thread }) => thread) };
};
