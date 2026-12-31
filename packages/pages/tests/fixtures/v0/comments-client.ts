import { createHash, randomUUID } from 'node:crypto';
import { encodeAnchor } from '@sentropic/design-system-review-core';
import { sameOrigin, site, type Client } from './server-http.ts';

const CREATION = { kind: 'creation', aggregateVersion: 0 };

/** What the reader page sends for one signed-in person, as raw requests, so a test can also send what the page never would. */
export async function commentsClient(call: Client, cookie: string, pageId: string, release?: string) {
  const mount = `/api/comments/${pageId}`;
  const headers = { ...sameOrigin(site), Cookie: cookie, ...(release && { 'x-pages-release': release }) };
  const get = (tail: string) => call(mount + tail, { headers });
  const post = (tail: string, body: object) => call(mount + tail, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const contextResponse = await get('/context');
  const context = contextResponse.status === 200 ? JSON.parse(contextResponse.body) : null;
  const provenance = { attribution: context?.attribution };
  const wrap = (content: object, expected: object = CREATION, idempotencyKey: string | undefined = randomUUID()) =>
    ({ scope: context?.scope, content, decisionRef: '', expected, idempotencyKey });
  const ok = async (response: ReturnType<typeof post>) => {
    const { status, body } = await response;
    if (status !== 200) throw new Error(`${status} ${body}`);
    return JSON.parse(body);
  };
  type Comment = { threadId: string; commentId: string; hash: string; pins: object; text: string };
  const contentOf = (comment: Omit<Comment, 'hash' | 'text'>, text: string) => ({
    threadId: comment.threadId, commentId: comment.commentId, parentCommentId: null, ...comment.pins,
    body: { text, codec: context.bodyCodec }, provenance });
  async function add(threadId: string, pins: object, text: string): Promise<Comment> {
    const comment = { threadId, commentId: randomUUID(), pins };
    return { ...comment, text, hash: (await ok(post('/', wrap(contentOf(comment, text))))).hash };
  }
  return {
    context, status: contextResponse.status, get, post, wrap, contentOf,
    async create(text: string, anchor?: string): Promise<Comment> {
      const surfaceKey = anchor ?? encodeAnchor({ t: 'element', sel: 'h1:nth-of-type(1)', aid: 'heading', v: context.releaseId });
      const annotationId = randomUUID();
      const threadId = randomUUID();
      const { resource } = context;
      const source = { variant: 'observed', sourceVersion: context.releaseId, evidence: 'reader-consent' };
      const annotation = await ok(post('/annotations', wrap({ annotationId, primary: { resource, source }, secondary: [],
        visualAnchors: [{ anchor: { kind: 'ui', resource, source, surfaceKey, renderVersion: context.releaseId },
          frame: { width: 800, height: 600, digest: createHash('sha256').update('frame').digest('hex') },
          shape: { kind: 'box', x: 0, y: 0, width: 800, height: 600 }, shapeId: 'pick' }],
        body: { text: 'pin', codec: context.bodyCodec }, provenance })));
      const thread = await ok(post('/threads', wrap({ threadId, trigger: 'initial-registration', primary: { resource, source }, annotationId, provenance })));
      return add(threadId, { structureRevision: { id: threadId, hash: thread.hash },
        annotationPin: { annotationId, revisionHash: annotation.hash } }, text);
    },
    reply: (to: Comment, text: string) => add(to.threadId, to.pins, text),
    edit: (comment: Comment, text: string, hash = comment.hash, idempotencyKey?: string) =>
      post(`/${comment.commentId}/revisions`, wrap(contentOf(comment, text), { kind: 'revision', revisionHash: hash }, idempotencyKey)),
    remove: (comment: Pick<Comment, 'commentId'>, changes: object = {}) => post(`/${comment.commentId}/lifecycle`, {
      scope: context?.scope, objectKind: 'comment', objectId: comment.commentId, action: 'tombstone', archiveKind: null,
      reason: null, decisionRef: '', idempotencyKey: randomUUID(), expected: CREATION, ...changes }),
    thread: (threadId: string, action: 'archive' | 'restore', head?: string) => post(`/threads/${threadId}/lifecycle`, {
      scope: context.scope, objectKind: 'thread', objectId: threadId, action, archiveKind: action === 'archive' ? 'shared' : null,
      reason: null, decisionRef: '', idempotencyKey: randomUUID(), expected: head ? { kind: 'revision', revisionHash: head } : CREATION }),
    async texts(threadId: string) {
      const page = await ok(get(`/threads/${threadId}/comments`));
      return (page.records as { commentId: string; body: { text: string } }[]).map((record, index) =>
        ({ id: record.commentId, text: record.body.text, ...page.states[index] }));
    },
  };
}
