import { createHash } from 'node:crypto';
import { encodeAnchor } from '@sentropic/design-system-review-core';
import { encodePin, readPin, type ElementRef, type Point } from '../../core/src/review/anchor.ts';
import { AI_ATTRIBUTION } from '../../core/src/review/origin.ts';
import { declaredRoles, findCommentTargets, targetReference, type CommentTarget } from './artifact-create-targets.ts';
import { BODY_CODEC, type pageResource } from './validate-d12.ts';

export const commentCreateLimit = 25;
export const commentCreateRate = 10;
export type ArtifactCommentInput = { text: string; target?: CommentTarget & { mode?: 'declared' } };
export type ArtifactCreateCommand = { idempotencyKey: string; comments: ArtifactCommentInput[] };
export const targetStatuses = ['page', 'verified', 'declared'] as const;
type TargetStatus = (typeof targetStatuses)[number];
type TargetError = 'target_not_found' | 'target_ambiguous' | 'target_unverifiable';
export type ArtifactCreateResult =
  | { ok: true; items: { threadId: string; commentId: string; targetStatus: TargetStatus }[] }
  | { ok: false; code: TargetError | 'invalid_target'; index: number }
  | { ok: false; code: 'not_found' | 'conflict' | 'page_changed' | 'rate_limited' | 'comments_busy' };

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function durableId(key: string, index: number, kind: string) {
  const d = digest([key, index, kind]);
  return [d.slice(0, 8), d.slice(8, 12), '8' + d.slice(13, 16), 'a' + d.slice(17, 20), d.slice(20, 32)].join('-');
}

type CreationPort = {
  firstAnnotation(id: string): Promise<{ releaseId: string; digest: string } | undefined>;
  html(releaseId: string): Promise<string | undefined>;
  current(): Promise<string | undefined>;
  post(tail: string, key: string, content: object): Promise<{ hash: string } | null>;
};
type Page = { principal: string; releaseId: string; resource: ReturnType<typeof pageResource> };

function visualOf(resource: Page['resource'], releaseId: string, batchDigest: string, ref?: ElementRef) {
  const points: Point[] = [[0, 0], [1, 0], [1, 1], [0, 1]];
  const source = { variant: 'observed', sourceVersion: releaseId, evidence: 'reader-consent' };
  const surfaceKey = encodeAnchor({ t: 'element', sel: ref?.path ?? ':scope', v: releaseId });
  const shapeId = ref ? encodePin({ kind: 'block', context: { version: releaseId, width: 1, height: 1, zoom: 1, theme: 'light' },
    elements: [{ ...ref, points, share: 1 }], container: { path: ref.path, points } }) : 'pick';
  if (ref && !readPin(shapeId, releaseId)) throw new Error('Invalid generated comment pin');
  return { anchor: { kind: 'ui', resource, source, surfaceKey, renderVersion: releaseId },
    frame: { width: 1, height: 1, digest: batchDigest },
    shape: { kind: 'box', x: 0, y: 0, width: 1, height: 1 }, shapeId };
}

export async function createArtifactThreads(page: Page, command: ArtifactCreateCommand, store: CreationPort): Promise<ArtifactCreateResult> {
  const { comments, idempotencyKey } = command;
  const { resource } = page;
  const key = digest(['pages-mcp-create-v1', resource.scope, page.principal, resource.id, idempotencyKey]);
  const batchDigest = digest(comments);
  const first = await store.firstAnnotation(durableId(key, 0, 'annotation'));
  if (first && first.digest !== batchDigest) return { ok: false, code: 'conflict' };
  const releaseId = first?.releaseId ?? page.releaseId;
  const targets: { target: CommentTarget; index: number }[] = [];
  const refs = new Map<number, ElementRef>();
  for (const [index, { target }] of comments.entries()) {
    if (!target) continue;
    if (target.mode === 'declared') {
      const ref = declaredRoles.has(target.role) && targetReference(target);
      if (!ref) return { ok: false, code: 'invalid_target', index };
      refs.set(index, ref);
    } else {
      targets.push({ target, index });
    }
  }
  if (targets.length) {
    const html = await store.html(releaseId);
    if (html === undefined) return { ok: false, code: 'target_unverifiable', index: targets[0].index };
    const found = findCommentTargets(html, targets.map(({ target }) => target));
    for (const [i, ref] of found.entries()) {
      const { index } = targets[i];
      if (typeof ref === 'string') return { ok: false, code: ref, index };
      refs.set(index, ref);
    }
  }

  const prepared = comments.map(({ text, target }, index) => ({
    text, targetStatus: target ? target.mode ?? 'verified' : 'page',
    annotationId: durableId(key, index, 'annotation'), threadId: durableId(key, index, 'thread'),
    commentId: durableId(key, index, 'comment'), visual: visualOf(resource, releaseId, batchDigest, refs.get(index)),
  }));
  const current = await store.current();
  if (!current) return { ok: false, code: 'not_found' };
  if (!first && current !== releaseId) return { ok: false, code: 'page_changed' };
  const items: { threadId: string; commentId: string; targetStatus: TargetStatus }[] = [];
  const provenance = { attribution: AI_ATTRIBUTION };
  for (const { text, targetStatus, annotationId, threadId, commentId, visual } of prepared) {
    const primary = { resource, source: visual.anchor.source };
    // The first annotation binds this key to the entire payload and release.
    // Canonical receipts make each step replayable after a lost answer or a partial batch.
    const annotation = await store.post('/annotations', annotationId, { annotationId, primary, secondary: [], visualAnchors: [visual],
      body: { text: 'pin', codec: BODY_CODEC }, provenance });
    if (!annotation) return { ok: false, code: 'conflict' };
    const thread = await store.post('/threads', threadId, { threadId, trigger: 'initial-registration', primary, annotationId, provenance });
    if (!thread) return { ok: false, code: 'conflict' };
    const comment = await store.post('/', commentId, { threadId, commentId, parentCommentId: null,
      structureRevision: { id: threadId, hash: thread.hash }, annotationPin: { annotationId, revisionHash: annotation.hash },
      body: { text, codec: BODY_CODEC }, provenance });
    if (!comment) return { ok: false, code: 'conflict' };
    items.push({ threadId, commentId, targetStatus });
  }
  return { ok: true, items };
}

// Bound account state, concurrent batches and attempted batches on each instance.
export function createCommentAdmission(now: () => number) {
  const windows = new Map<string, { expires: number; attempts: number }>();
  let active = 0;
  return async (principal: string, run: () => Promise<ArtifactCreateResult>): Promise<ArtifactCreateResult> => {
    if (active >= 2) return { ok: false, code: 'comments_busy' };
    const time = now();
    for (const [account, entry] of windows) {
      if (entry.expires <= time) windows.delete(account);
    }
    const window = windows.get(principal) ?? { expires: time + 60_000, attempts: 0 };
    if (window.attempts >= commentCreateRate || (!windows.has(principal) && windows.size >= 2048))
      return { ok: false, code: 'rate_limited' };
    window.attempts++;
    windows.set(principal, window);
    active++;
    try { return await run(); } finally { active--; }
  };
}
