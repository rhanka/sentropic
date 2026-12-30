import type { TenantContext } from '@sentropic/contracts';
import type { Comment } from '../../../../packages/comments/src/types.js';
import { CommentNotFoundError, ThreadNotFoundError, type CommentStore } from '../../../../packages/comments/src/store.js';
import { browser } from '../browser.js';
import { retentionMs } from './db.js';

export type StoredComment = { comment: Comment; expiresAt: number };
export const commentOwner: TenantContext = { tenantId: 'local', workspaceId: 'pages', userId: 'owner' };
export const maxCommentChars = 4_000;

export function createPageComments(now = Date.now, newId = () => crypto.randomUUID()): Pick<CommentStore, 'add' | 'get' | 'listByTarget' | 'delete'> & {
  purge(): Promise<void>;
} {
  const belongs = (tenant: TenantContext, comment: Comment) =>
    tenant.tenantId === comment.tenant.tenantId && tenant.workspaceId === comment.tenant.workspaceId;
  const expiry = () => now() + retentionMs;
  const order = (a: Comment, b: Comment) => a.createdAt.localeCompare(b.createdAt) || (a.id < b.id ? -1 : Number(a.id > b.id));
  async function update<T>(apply: (rows: StoredComment[]) => T) {
    return navigator.locks.request('web-sessions:comments', async () => {
      const { comments } = await browser.storage.local.get('comments');
      const rows = (comments ?? []).filter(row => row.expiresAt > now());
      const result = apply(rows);
      if (comments?.length || rows.length) await browser.storage.local.set({ comments: rows });
      return result;
    });
  }

  return {
    add: (tenant, input) => update(rows => {
      if (!input.body.trim() || input.body.length > maxCommentChars) throw Error('too_long');
      const { target, author, body, assignedTo, provenance } = input;
      if (input.threadId !== undefined && !rows.some(({ comment }) => belongs(tenant, comment)
        && comment.threadId === input.threadId && comment.target.kind === target.kind
        && comment.target.id === target.id)) throw new ThreadNotFoundError(input.threadId);
      const threadId = input.threadId ?? newId();
      const comment: Comment = { id: newId(), threadId, tenant: { ...tenant }, target: { ...target },
        author: { ...author }, body, assignedTo, provenance: provenance && { ...provenance },
        state: 'open', createdAt: new Date(now()).toISOString() };
      rows.push({ comment, expiresAt: expiry() });
      return comment;
    }),
    get: (tenant, id) => update(rows => {
      const row = rows.find(({ comment }) => comment.id === id && belongs(tenant, comment));
      if (!row) return null;
      row.expiresAt = expiry();
      return row.comment;
    }),
    listByTarget: (tenant, query) => update(rows => rows.filter(({ comment }) => belongs(tenant, comment)
      && comment.target.kind === query.kind && comment.target.id === query.id
      && (query.sectionKey === undefined || query.sectionKey === comment.target.sectionKey)
      && (query.status === undefined || comment.state === query.status)).map(row => {
      row.expiresAt = expiry();
      return row.comment;
    }).sort(order)),
    delete: (tenant, id) => update(rows => {
      const index = rows.findIndex(({ comment }) => comment.id === id && belongs(tenant, comment));
      if (index < 0) throw new CommentNotFoundError(id);
      rows.splice(index, 1);
    }),
    purge: () => update(() => undefined),
  };
}
