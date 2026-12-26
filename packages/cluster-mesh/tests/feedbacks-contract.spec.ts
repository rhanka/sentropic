import { describe, expect, it } from 'vitest';
import {
  FeedbackError,
  normalizeFeedbackText,
  requireFeedbackDecision,
  requireFeedbackStars,
  requireFeedbackTarget,
} from '../src/feedbacks/contract.js';
import {
  decodeFeedbackCursor,
  decodeFeedbackReference,
  encodeFeedbackCursor,
  isFeedbackReference,
  requireFeedbackLimit,
} from '../src/feedbacks/paging.js';
import { requireFeedbackReasonCode, requireFeedbackRevision } from '../src/feedbacks/contract.js';

const codeOf = (run: () => unknown): string => {
  try {
    run();
    return 'no-throw';
  } catch (error) {
    return error instanceof FeedbackError ? error.code : 'other';
  }
};

describe('feedbacks contract', () => {
  it('accepts a stp-games game target', () => {
    expect(requireFeedbackTarget({ app: 'stp-games', kind: 'game', id: 'chess' })).toEqual({
      app: 'stp-games',
      kind: 'game',
      id: 'chess',
    });
  });

  it('refuses malformed targets with invalid_target', () => {
    expect(codeOf(() => requireFeedbackTarget({ app: '', kind: 'game', id: 'chess' }))).toBe('invalid_target');
    expect(codeOf(() => requireFeedbackTarget({ app: 'stp-games', kind: 'game' }))).toBe('invalid_target');
    expect(codeOf(() => requireFeedbackTarget(null))).toBe('invalid_target');
    expect(codeOf(() => requireFeedbackTarget({ app: 'a/b', kind: 'game', id: 'chess' }))).toBe('invalid_target');
  });

  it('accepts only integer ratings from 1 to 5', () => {
    expect(requireFeedbackStars(1)).toBe(1);
    expect(requireFeedbackStars(5)).toBe(5);
    for (const bad of [0, 6, 3.5, '4', null, undefined]) {
      expect(codeOf(() => requireFeedbackStars(bad))).toBe('invalid_rating');
    }
  });

  it('trims a text and enforces 500 characters', () => {
    expect(normalizeFeedbackText('  hello  ')).toBe('hello');
    expect(normalizeFeedbackText(undefined)).toBeUndefined();
    expect(normalizeFeedbackText(null)).toBeNull();
    expect(normalizeFeedbackText('x'.repeat(500))).toHaveLength(500);
    expect(codeOf(() => normalizeFeedbackText('x'.repeat(501)))).toBe('invalid_text');
    expect(codeOf(() => normalizeFeedbackText('   '))).toBe('invalid_text');
    expect(codeOf(() => normalizeFeedbackText(42))).toBe('invalid_text');
  });

  it('accepts only approved or refused as a moderation decision', () => {
    expect(requireFeedbackDecision('approved')).toBe('approved');
    expect(requireFeedbackDecision('refused')).toBe('refused');
    expect(codeOf(() => requireFeedbackDecision('received'))).toBe('invalid_decision');
    expect(codeOf(() => requireFeedbackDecision('open'))).toBe('invalid_decision');
  });

  it('bounds page limits', () => {
    expect(requireFeedbackLimit(undefined)).toBe(20);
    expect(requireFeedbackLimit('1')).toBe(1);
    expect(requireFeedbackLimit('50')).toBe(50);
    expect(codeOf(() => requireFeedbackLimit('0'))).toBe('invalid_cursor');
    expect(codeOf(() => requireFeedbackLimit('51'))).toBe('invalid_cursor');
    expect(codeOf(() => requireFeedbackLimit('abc'))).toBe('invalid_cursor');
  });

  it('accepts only closed reason codes and positive integer revisions', () => {
    expect(requireFeedbackReasonCode(undefined)).toBeUndefined();
    expect(requireFeedbackReasonCode('spam')).toBe('spam');
    expect(codeOf(() => requireFeedbackReasonCode('rude'))).toBe('invalid_decision');
    expect(requireFeedbackRevision(2)).toBe(2);
    for (const bad of [0, -1, 1.5, '1', undefined]) {
      expect(codeOf(() => requireFeedbackRevision(bad))).toBe('invalid_decision');
    }
  });

  it('accepts only a random rating reference, never an encoded account id', () => {
    const reference = '123e4567-e89b-42d3-a456-426614174000';
    expect(isFeedbackReference(reference)).toBe(true);
    expect(decodeFeedbackReference(reference)).toBe(reference);
    expect(decodeFeedbackReference('%%bad%%')).toBeNull();
    expect(decodeFeedbackReference('acct-1')).toBeNull();
    expect(decodeFeedbackReference(42)).toBeNull();
    const legacyBlob = Buffer.from(JSON.stringify(['stp-games', 'game', 'chess', 'acct-1']), 'utf8').toString('base64url');
    expect(decodeFeedbackReference(legacyBlob)).toBeNull();
  });

  it('round-trips a cursor of one date and one identifier and refuses a forged one', () => {
    const reference = '123e4567-e89b-42d3-a456-426614174000';
    const cursor = encodeFeedbackCursor('2026-12-22T22:00:00.000Z', reference);
    expect(decodeFeedbackCursor(cursor)).toEqual({ updatedAt: '2026-12-22T22:00:00.000Z', id: reference });
    expect(codeOf(() => decodeFeedbackCursor('%%not-a-cursor%%'))).toBe('invalid_cursor');
    expect(codeOf(() => decodeFeedbackCursor(Buffer.from('{"a":1}').toString('base64url')))).toBe('invalid_cursor');
    const legacy = Buffer.from(JSON.stringify({ updatedAt: '2026-12-22T22:00:00.000Z', key: '["stp-games","game","chess","a1"]' }), 'utf8').toString('base64url');
    expect(codeOf(() => decodeFeedbackCursor(legacy))).toBe('invalid_cursor');
    const extra = Buffer.from(JSON.stringify({ updatedAt: '2026-12-22T22:00:00.000Z', id: reference, accountId: 'a1' }), 'utf8').toString('base64url');
    expect(codeOf(() => decodeFeedbackCursor(extra))).toBe('invalid_cursor');
    const badDate = Buffer.from(JSON.stringify({ updatedAt: 'not-a-date', id: reference }), 'utf8').toString('base64url');
    expect(codeOf(() => decodeFeedbackCursor(badDate))).toBe('invalid_cursor');
  });
});
