import { describe, expect, it } from 'vitest';

import {
  bindDecisions,
  capCommentBody,
  decisionAnswerDedupeKey,
  decisionAnswerEnvelopeId,
  validateDecisionAnswerBody,
  type DossierLedger,
  type PagesComment,
} from '../src/decision-answer/index.js';

const ARTIFACT_ID = '0b6f2d4e-1c3a-4f5e-9a7b-2d1e3f4a5b6c';
const T0 = Date.parse('2026-12-19T10:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();

export const release = (releaseId: string, extra: Record<string, unknown> = {}) => ({
  releaseId,
  questions: [
    { code: 'D1', questionId: 'q-alpha', trackDecisionId: '01JFIXTURE0000000000000001', proof: 'claim-ok',
      options: [{ code: 'A', optionId: 'opt-alpha-1' }, { code: 'B', optionId: 'opt-alpha-2' }] },
    { code: 'D2', questionId: 'q-beta', trackDecisionId: null, proof: 'native-required',
      options: [{ code: 'A', optionId: 'opt-beta-1' }, { code: 'B', optionId: 'opt-beta-2' }] },
  ],
  ...extra,
});

export const ledger = (): DossierLedger => ({
  federation: 'fixture-prod',
  workspaceRef: 'ws-fixture',
  currentReleaseId: 'rel-1',
  requester: { instance: 'workstation-a:fixture', h2aSessionId: 'sess-fixture-0001' },
  releases: [release('rel-0'), release('rel-1')],
});

export const comment = (commentId: string, createdAt: number, patch: Partial<PagesComment> = {}): PagesComment => ({
  commentId,
  threadId: 'thr-1',
  anchor: 'q-banner',
  threadReleaseId: 'rel-1',
  principal: 'owner@example.test',
  isOwner: true,
  attribution: { kind: 'human' },
  via: 'pages-browser-session',
  createdAt: iso(createdAt),
  editedAt: null,
  archived: false,
  body: 'D1 A',
  ...patch,
});

/** A C7-shaped envelope body around one comment, for the closed-schema tests. */
export function envelopeBody(c: PagesComment, decisions = bindDecisions(ledger(), c)) {
  const led = ledger();
  return {
    kind: 'decision-answer',
    v: 1,
    source: 'pages',
    federation: led.federation,
    workspaceRef: led.workspaceRef,
    artifactId: ARTIFACT_ID,
    ledgerReleaseId: led.currentReleaseId,
    requester: { ...led.requester },
    comment: {
      commentId: c.commentId, threadId: c.threadId, anchor: c.anchor, threadReleaseId: c.threadReleaseId,
      principal: c.principal, isOwner: c.isOwner, attribution: c.attribution ?? {}, via: 'pages-browser-session',
      createdAt: c.createdAt, editedAt: c.editedAt, archived: c.archived, body: c.body,
    },
    decisions,
    supersedes: null,
    notice: null,
    otherCommentsSinceLast: 0,
    dedupeKey: decisionAnswerDedupeKey(c),
    attestation: 'none',
  };
}

describe('C5 binding (from h2a #1199)', () => {
  it('binds a bound answer with questionId, optionId, trackDecisionId and proof', () => {
    const decisions = bindDecisions(ledger(), comment('c-1', T0, { body: 'D1 A — Keep the plan · D2 B (commentaire : fine)' }));
    expect(decisions).toStrictEqual([
      { code: 'D1', optionCode: 'A', questionId: 'q-alpha', optionId: 'opt-alpha-1',
        trackDecisionId: '01JFIXTURE0000000000000001', note: null, binding: 'bound', proof: 'claim-ok' },
      { code: 'D2', optionCode: 'B', questionId: 'q-beta', optionId: 'opt-beta-2',
        trackDecisionId: null, note: 'fine', binding: 'bound', proof: 'native-required' },
    ]);
  });

  it('a stale, unknown or null release never binds an option; the raw text still travels', () => {
    const led = ledger();
    const pick = (c: PagesComment) => bindDecisions(led, c).map(d => [d.code, d.optionCode, d.optionId, d.binding]);
    expect(pick(comment('c-stale', T0, { threadReleaseId: 'rel-0', body: 'D1 A' }))).toStrictEqual([['D1', 'A', null, 'stale-release']]);
    expect(pick(comment('c-unknown', T0, { threadReleaseId: 'rel-9', body: 'D1 B' }))).toStrictEqual([['D1', 'B', null, 'unknown-release']]);
    expect(pick(comment('c-null', T0, { threadReleaseId: null, body: 'D2 A' }))).toStrictEqual([['D2', 'A', null, 'unknown-release']]);
    expect(pick(comment('c-code', T0, { body: 'D7 A · D1 Z · D2 —' }))).toStrictEqual([
      ['D7', 'A', null, 'unknown-code'], ['D1', 'Z', null, 'unknown-code'], ['D2', null, null, 'unanswered']]);
    expect(pick(comment('c-arch', T0, { archived: true, body: 'D1 B' }))).toStrictEqual([['D1', 'B', null, 'archived']]);
    expect(bindDecisions(led, comment('c-prose', T0, { body: 'Looks good to me, go ahead.' }))).toStrictEqual([]);
  });

  it('test 17 of #1206: the real owner answer « Réponse : D1 A · D2 B » binds both decisions', () => {
    const decisions = bindDecisions(ledger(), comment('c-real', T0, { body: 'Réponse : D1 A · D2 B' }));
    expect(decisions.map(d => [d.code, d.optionCode, d.optionId, d.binding])).toStrictEqual([
      ['D1', 'A', 'opt-alpha-1', 'bound'],
      ['D2', 'B', 'opt-beta-2', 'bound'],
    ]);
    expect(bindDecisions(ledger(), comment('c-prose', T0, { body: 'Réponse : merci' }))).toStrictEqual([]);
  });
});

describe('C7 closed schema and deterministic id (from h2a #1199)', () => {
  it('accepts a well-formed body and rejects any unknown field or attestation', () => {
    const body = envelopeBody(comment('c-1', T0, { body: 'D1 A · D2 B' }));
    expect(validateDecisionAnswerBody(body)).toStrictEqual([]);
    expect(validateDecisionAnswerBody({ ...body, ownerProof: { verified: true } })).not.toStrictEqual([]);
    expect(validateDecisionAnswerBody({ ...body, answeredBy: { principal: 'x' } })).not.toStrictEqual([]);
    expect(validateDecisionAnswerBody({ ...body, attestation: 'owner-verified' })).not.toStrictEqual([]);
    expect(validateDecisionAnswerBody({ ...body, comment: { ...body.comment, verified: true } })).not.toStrictEqual([]);
    expect(validateDecisionAnswerBody({ ...body, decisions: [{ ...body.decisions[0], ownerProof: 1 }] })).not.toStrictEqual([]);
    expect(validateDecisionAnswerBody({ ...body, decisions: [{ ...body.decisions[0], binding: 'verified' }] })).not.toStrictEqual([]);
    const { dedupeKey, ...missing } = body;
    expect(validateDecisionAnswerBody(missing)).not.toStrictEqual([]);
  });

  it('rejects wrong field types and out-of-range values (Helium B2, type-closed C7)', () => {
    const body = envelopeBody(comment('c-1', T0, { body: 'D1 A · D2 B' }));
    expect(validateDecisionAnswerBody(body)).toStrictEqual([]);

    // Non-string where a string is required.
    for (const f of ['federation', 'workspaceRef', 'artifactId', 'ledgerReleaseId', 'dedupeKey'] as const) {
      expect(validateDecisionAnswerBody({ ...body, [f]: 42 }), f).not.toStrictEqual([]);
      expect(validateDecisionAnswerBody({ ...body, [f]: null }), f).not.toStrictEqual([]);
    }
    expect(validateDecisionAnswerBody({ ...body, requester: { ...body.requester, instance: 42 } })).not.toStrictEqual([]);
    expect(validateDecisionAnswerBody({ ...body, requester: { ...body.requester, h2aSessionId: null } })).not.toStrictEqual([]);
    expect(validateDecisionAnswerBody({ ...body, requester: ['instance', 'sess'] })).not.toStrictEqual([]);

    // Comment field types.
    expect(validateDecisionAnswerBody({ ...body, comment: { ...body.comment, commentId: 42 } })).not.toStrictEqual([]);
    expect(validateDecisionAnswerBody({ ...body, comment: { ...body.comment, body: 42 } })).not.toStrictEqual([]);
    expect(validateDecisionAnswerBody({ ...body, comment: { ...body.comment, isOwner: 'yes' } })).not.toStrictEqual([]);
    expect(validateDecisionAnswerBody({ ...body, comment: { ...body.comment, archived: 1 } })).not.toStrictEqual([]);
    expect(validateDecisionAnswerBody({ ...body, comment: { ...body.comment, threadReleaseId: 42 } })).not.toStrictEqual([]);
    expect(validateDecisionAnswerBody({ ...body, comment: { ...body.comment, editedAt: 42 } })).not.toStrictEqual([]);
    expect(validateDecisionAnswerBody({ ...body, comment: { ...body.comment, bodyTruncated: 'yes' } })).not.toStrictEqual([]);

    // otherCommentsSinceLast: non-negative integer.
    expect(validateDecisionAnswerBody({ ...body, otherCommentsSinceLast: -1 })).not.toStrictEqual([]);
    expect(validateDecisionAnswerBody({ ...body, otherCommentsSinceLast: 1.5 })).not.toStrictEqual([]);
    expect(validateDecisionAnswerBody({ ...body, otherCommentsSinceLast: '0' })).not.toStrictEqual([]);

    // Decision field types.
    expect(validateDecisionAnswerBody({ ...body, decisions: [{ ...body.decisions[0], code: 42 }] })).not.toStrictEqual([]);
    expect(validateDecisionAnswerBody({ ...body, decisions: [{ ...body.decisions[0], optionCode: 42 }] })).not.toStrictEqual([]);
    expect(validateDecisionAnswerBody({ ...body, decisions: [{ ...body.decisions[0], note: 42 }] })).not.toStrictEqual([]);
    expect(validateDecisionAnswerBody({ ...body, decisions: [{ ...body.decisions[0], trackDecisionId: 42 }] })).not.toStrictEqual([]);

    // supersedes field types.
    expect(validateDecisionAnswerBody({ ...body, supersedes: { commentId: 42, editedAt: null } })).not.toStrictEqual([]);
    expect(validateDecisionAnswerBody({ ...body, supersedes: { commentId: 'c-0', editedAt: 42 } })).not.toStrictEqual([]);

    // Body over the 8 KiB cap.
    expect(validateDecisionAnswerBody({ ...body, comment: { ...body.comment, body: 'x'.repeat(9_000) } })).not.toStrictEqual([]);

    // decisions not an array.
    expect(validateDecisionAnswerBody({ ...body, decisions: 'D1 A' })).not.toStrictEqual([]);
  });

  it('the deterministic id collapses a redelivery and separates an archive notice (F2)', () => {
    const c = comment('c-1', T0, { editedAt: iso(T0 + 30_000), body: 'D1 B' });
    expect(decisionAnswerEnvelopeId(ARTIFACT_ID, c)).toBe(decisionAnswerEnvelopeId(ARTIFACT_ID, { ...c }));
    expect(decisionAnswerEnvelopeId(ARTIFACT_ID, c)).toMatch(/^dra:[0-9a-f]{24}$/);
    // F2: the archive state is part of the id, so an archive notice never overwrites the original.
    expect(decisionAnswerEnvelopeId(ARTIFACT_ID, { ...c, archived: true })).not.toBe(decisionAnswerEnvelopeId(ARTIFACT_ID, c));
    expect(decisionAnswerDedupeKey(c)).toBe(`c-1@${iso(T0 + 30_000)}@live`);
    expect(decisionAnswerDedupeKey({ ...c, archived: true })).toBe(`c-1@${iso(T0 + 30_000)}@archived`);
    expect(decisionAnswerDedupeKey(comment('c-2', T0))).toBe('c-2@orig@live');
  });

  it('caps the body at 8 KiB UTF-8 with bodyTruncated, on a code-point boundary', () => {
    expect(capCommentBody('D1 A')).toStrictEqual({ body: 'D1 A', bodyTruncated: false });
    const long = capCommentBody(`D1 A\n${'x'.repeat(9_000)}`);
    expect(long.bodyTruncated).toBe(true);
    expect(new TextEncoder().encode(long.body).length).toBeLessThanOrEqual(8 * 1024);
    // A multi-byte character at the cut is never split.
    const multiByte = capCommentBody('é'.repeat(5_000));
    expect(multiByte.bodyTruncated).toBe(true);
    expect(() => new TextDecoder('utf-8', { fatal: true }).decode(new TextEncoder().encode(multiByte.body))).not.toThrow();
  });
});
