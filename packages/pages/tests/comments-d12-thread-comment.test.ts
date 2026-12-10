import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCommentRevision, createThreadStructureRevision } from '../server/comments/node_modules/@sentropic/comments/dist/index.js';
import { COMMENTS_CAPACITY } from '../server/comments/comments.ts';
import { ATTRIBUTION, BODY_CODEC, validateD1Creation, type D12PinReader } from '../server/comments/validate-d12.ts';
const scope = { tenantId: 'pages-preprod', workspaceId: `personal:${'a'.repeat(64)}` };
const id = (n: number) => `${String(n).padStart(8, '0')}-1111-4111-8111-111111111111`;
const [pageId, siblingId, R1, R2, commentId, replyId] = [1, 2, 3, 4, 5, 6].map(id);
const context = (releaseId = R1) => ({ scope, pageId, releaseId });
const primary = (sourceVersion = R1, page = pageId, evidence = 'reader-consent') => ({
  resource: { scope, namespace: 'artifacts', kind: 'artifact', id: page }, source: { variant: 'observed', sourceVersion, evidence },
});
const reg = { principal: 'b'.repeat(64), registeredAt: 1717000000123 };
const attribution = { ...ATTRIBUTION };
const codec = { ...BODY_CODEC, extensions: [...BODY_CODEC.extensions] };
const body = { text: 'hello', codec };
const pair = (n: number, target = primary()) => ({
  thread: { threadId: id(n), annotationId: id(n + 1), trigger: 'initial-registration', primary: target, provenance: { attribution } },
  structureRevision: { id: id(n), hash: `thread-${n}` }, annotationPin: { annotationId: id(n + 1), revisionHash: `annotation-${n}` },
});
const old = pair(7), other = pair(9), fresh = pair(11, primary(R2)), sibling = pair(13, primary(R1, siblingId));
const cmt = (p = old, cid = commentId) => ({
  threadId: p.thread.threadId, commentId: cid, parentCommentId: null,
  structureRevision: p.structureRevision, annotationPin: p.annotationPin, body, provenance: { attribution },
});
const heads = (...pairs: ReturnType<typeof pair>[]): D12PinReader => ({
  readAnnotationHead: (id) => pairs.map(({ thread, annotationPin }) => ({ annotationId: thread.annotationId, primary: thread.primary, hash: annotationPin.revisionHash })).find((head) => head.annotationId === id) ?? null,
  readThreadHead: (id) => pairs.map(({ thread, structureRevision }) => ({ ...thread, hash: structureRevision.hash })).find((head) => head.threadId === id) ?? null,
});
const reader = heads(old, other, fresh, sibling);
test('W-M2-3/W-M2-4/W-M2-6 reject deviations that the canonical constructors hash', async () => {
  const cases: Array<[string, 'thread' | 'comment', Record<string, unknown>]> = [
    ['M2-3 segments', 'comment', { ...cmt(), body: { ...body, segments: [{ start: 0, end: 5, digest: 'd' }] } }],
    ['M2-3 commonmark', 'comment', { ...cmt(), body: { ...body, codec: { ...codec, format: 'commonmark' } } }],
    ['M2-3 codecId', 'comment', { ...cmt(), body: { ...body, codec: { ...codec, codecId: 'other-v1' } } }],
    ['M2-3 attribution', 'comment', { ...cmt(), provenance: { attribution: { ...attribution, evidence: 'other' } } }],
    ['M2-4 stale stamp', 'thread', { ...old.thread, primary: primary(id(99)) }],
    ['M2-4 evidence', 'thread', { ...old.thread, primary: primary(R1, pageId, 'self-declared') }],
    ['M2-6 trigger', 'thread', { ...old.thread, trigger: 'reanchoring' }],
    ['M2-6 null annotation', 'thread', { ...old.thread, annotationId: null }],
    ['M2-6 parent', 'comment', { ...cmt(old, replyId), parentCommentId: commentId }],
    ['M2-6 fabricated structure hash', 'comment', { ...cmt(), structureRevision: { ...old.structureRevision, hash: 'f'.repeat(64) } }],
    ['M2-6 mismatched annotation', 'comment', { ...cmt(), annotationPin: other.annotationPin }],
  ];
  for (const [label, kind, content] of cases) {
    const input = { ...content, scope, provenance: { ...(content.provenance as object), registration: reg } };
    const create = kind === 'thread' ? createThreadStructureRevision : createCommentRevision;
    assert.ok(create(null, input as Parameters<typeof createThreadStructureRevision>[1] & Parameters<typeof createCommentRevision>[1], COMMENTS_CAPACITY).hash, label);
  }
  for (const [label, kind, content] of cases) await assert.rejects(async () => validateD1Creation(kind, content, context(), undefined, reader), /invalid-request/, label);
});
test('W-M2-9 accepts replies to old and new heads and rejects cross-thread or sibling-page pins', async () => {
  for (const [p, release] of [[old, R1], [fresh, R2]] as const) {
    await validateD1Creation('thread', p.thread, context(release), undefined, reader);
    await validateD1Creation('comment', cmt(p, p === old ? commentId : id(15)), context(release), undefined, reader);
    await validateD1Creation('comment', cmt(p, p === old ? replyId : id(16)), context(R2), undefined, reader);
  }
  await assert.rejects(async () => validateD1Creation('comment', { ...cmt(old, replyId), annotationPin: other.annotationPin }, context(R2), undefined, reader), /pin linkage/);
  await assert.rejects(async () => validateD1Creation('comment', cmt(sibling, replyId), context(R2), undefined, reader), /pin resource PAGE/);
});
