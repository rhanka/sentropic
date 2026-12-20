/**
 * Decision-dossier return flow, contract C7: the deterministic `dra:` envelope
 * id, the dedupe key, the 8 KiB body cap and the closed `decision-answer`
 * schema validator. Moved from rhanka/h2a #1199; the signed deposit
 * (`depositRelayEnvelope`) stays in h2a.
 *
 * Pure and browser-safe: imports only the package's own pure `sha256Hex`
 * (no `node:`, no hono, no zod).
 *
 * F2 correction (SUPPORT-PASS): the id and the dedupe key carry the archive
 * state, so an archive notice never overwrites the original answer in the
 * inbox: `dra:` + sha256(artifactId|commentId|editedAt|live-or-archived)[0:24].
 */

import { sha256Hex } from '../sha256.js';

/** A Pages `artifacts_comments_list` item (merged tool fields, unchanged). */
export interface PagesComment {
  commentId: string;
  threadId: string;
  anchor: string;
  threadReleaseId: string | null;
  principal: string;
  isOwner: boolean;
  attribution?: unknown;
  via?: string;
  createdAt: string;
  editedAt: string | null;
  archived: boolean;
  body: string;
}

export const DECISION_ANSWER_CONTENT_TYPE = 'application/vnd.sentropic.decision-answer+json;v=1';
export const PAGES_VIA = 'pages-browser-session';
/** C7: the raw owner body travels capped at 8 KiB, with `bodyTruncated` when cut. */
export const BODY_CAP_BYTES = 8 * 1024;

const TOP = 'kind v source federation workspaceRef artifactId ledgerReleaseId requester comment decisions supersedes notice otherCommentsSinceLast dedupeKey attestation';
const COMMENT = 'commentId threadId anchor threadReleaseId principal isOwner attribution via createdAt editedAt archived body';
const DECISION = 'code optionCode questionId optionId trackDecisionId note binding proof';
const BINDINGS = ['bound', 'stale-release', 'unknown-release', 'unknown-code', 'unanswered', 'archived'];

/** The archive state carried by the `dra:` id and the dedupe key (F2): `live` or `archived`. */
export const archiveState = (comment: Pick<PagesComment, 'archived'>): 'live' | 'archived' =>
  comment.archived === true ? 'archived' : 'live';

/** C6: the dedupe key of one comment revision, archive state included (F2). */
export const decisionAnswerDedupeKey = (comment: Pick<PagesComment, 'commentId' | 'editedAt' | 'archived'>): string =>
  `${comment.commentId}@${comment.editedAt ?? 'orig'}@${archiveState(comment)}`;

/**
 * C7 deterministic id: one inbox file per (artifactId, commentId, editedAt, archive state),
 * so redeliveries collapse and an archive notice never overwrites the original (F2).
 */
export const decisionAnswerEnvelopeId = (artifactId: string, comment: Pick<PagesComment, 'commentId' | 'editedAt' | 'archived'>): string =>
  `dra:${sha256Hex(`${artifactId}|${comment.commentId}|${comment.editedAt ?? ''}|${archiveState(comment)}`).slice(0, 24)}`;

/**
 * C7: cap the raw body at 8 KiB of UTF-8 without cutting a multi-byte character,
 * and report whether the cap cut it (`bodyTruncated`).
 */
export function capCommentBody(body: string): { body: string; bodyTruncated: boolean } {
  const bytes = new TextEncoder().encode(body);
  if (bytes.length <= BODY_CAP_BYTES) return { body, bodyTruncated: false };
  let cut = BODY_CAP_BYTES;
  // Walk back over UTF-8 continuation bytes (10xxxxxx) so the cut stays on a code-point boundary.
  while (cut > 0 && (bytes[cut] & 0xc0) === 0x80) cut--;
  return { body: new TextDecoder().decode(bytes.subarray(0, cut)), bodyTruncated: true };
}

function closed(value: unknown, keys: string, at: string, errors: string[], optional = ''): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    errors.push(`${at}: not an object`);
    return;
  }
  const allowed = `${keys} ${optional}`.split(' ').filter(Boolean);
  for (const key of Object.keys(value)) if (!allowed.includes(key)) errors.push(`${at}.${key}: unknown field`);
  for (const key of keys.split(' ')) if (!(key in value)) errors.push(`${at}.${key}: missing`);
}

/**
 * C7 closed schema: any unknown field (`ownerProof`, `answeredBy`, ...) or any
 * attestation but `"none"` is a rejection. Returns the list of errors; empty means valid.
 */
export function validateDecisionAnswerBody(body: unknown): string[] {
  const errors: string[] = [];
  closed(body, TOP, 'body', errors);
  const b = (body ?? {}) as Record<string, any>;
  if (b.kind !== 'decision-answer' || b.v !== 1 || b.source !== 'pages' || b.attestation !== 'none') {
    errors.push('body: not a decision-answer v1 from pages with attestation none');
  }
  if (![null, 'edited', 'archived', 'newer-answer'].includes(b.notice)) errors.push('body.notice: invalid');
  closed(b.requester, 'instance h2aSessionId', 'body.requester', errors);
  closed(b.comment, COMMENT, 'body.comment', errors, 'bodyTruncated');
  if (b.comment?.via !== PAGES_VIA) errors.push('body.comment.via: invalid');
  if (b.supersedes !== null) closed(b.supersedes, 'commentId editedAt', 'body.supersedes', errors);
  if (!Array.isArray(b.decisions)) errors.push('body.decisions: not an array');
  else b.decisions.forEach((d: any, i: number) => {
    closed(d, DECISION, `body.decisions[${i}]`, errors);
    if (!BINDINGS.includes(d?.binding) || !['claim-ok', 'native-required'].includes(d?.proof)) {
      errors.push(`body.decisions[${i}]: binding/proof`);
    }
  });
  return errors;
}
