import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AUTHENTICATED_HUMAN_ATTRIBUTION } from '@sentropic/comments';
import { AI_APPROVED_NEW_TEXT_ATTRIBUTION, AI_APPROVED_SAME_TEXT_ATTRIBUTION, AI_ATTRIBUTION,
  PAGE_ATTRIBUTION, approvalOf, originOf } from '../core/src/review/origin.ts';

const at = '2026-12-29T10:00:00.000Z';

test('the core constants spell the stored values', () => {
  assert.deepEqual(PAGE_ATTRIBUTION, AUTHENTICATED_HUMAN_ATTRIBUTION);
  assert.deepEqual(AI_ATTRIBUTION, { variant: 'ai', assertionClass: 'self-declared', evidence: 'mcp-access-token' });
  assert.deepEqual(AI_APPROVED_SAME_TEXT_ATTRIBUTION, { variant: 'ai', assertionClass: 'human-approved', evidence: 'site-session-same-text' });
  assert.deepEqual(AI_APPROVED_NEW_TEXT_ATTRIBUTION, { variant: 'ai', assertionClass: 'human-approved', evidence: 'site-session-new-text' });
});

test('each stored attribution gives its origin and approval', () => {
  assert.deepEqual([PAGE_ATTRIBUTION, AI_ATTRIBUTION, AI_APPROVED_SAME_TEXT_ATTRIBUTION,
    AI_APPROVED_NEW_TEXT_ATTRIBUTION].map(originOf), ['page', 'ai', 'ai_approved', 'ai_approved']);
  assert.deepEqual(approvalOf(AI_APPROVED_SAME_TEXT_ATTRIBUTION, 'Ada', at), { by: 'Ada', at, sameText: true });
  assert.deepEqual(approvalOf(AI_APPROVED_NEW_TEXT_ATTRIBUTION, 'Ada', at), { by: 'Ada', at, sameText: false });
  assert.equal(approvalOf(AI_ATTRIBUTION, 'Ada', at), null);
  assert.equal(approvalOf(PAGE_ATTRIBUTION, 'Ada', at), null);
  assert.equal(approvalOf(AI_APPROVED_SAME_TEXT_ATTRIBUTION, 'Ada', null), null);
});

test('anything else is unknown, never approved', () => {
  const unknown: unknown[] = [
    { variant: 'ai', assertionClass: 'human-approved', evidence: 'site-session' },
    { variant: 'ai', assertionClass: 'self-declared', evidence: 'imported' },
    { variant: 'ai', assertionClass: 'human-approved', evidence: 'mcp-access-token' },
    { variant: 'human', assertionClass: 'human-approved', evidence: 'site-session-same-text' },
    { variant: 'unknown', classification: 'imported' },
    { ...AI_ATTRIBUTION, sourceLocalId: 'x' },
    { variant: 'ai' }, {}, null, undefined, 'ai', [],
  ];
  for (const value of unknown) {
    assert.equal(originOf(value), 'unknown', JSON.stringify(value));
    assert.equal(approvalOf(value, 'Ada', at), null, JSON.stringify(value));
  }
});
