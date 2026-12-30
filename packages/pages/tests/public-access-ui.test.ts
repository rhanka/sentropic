import assert from 'node:assert/strict';
import { test } from 'node:test';
import { accessChoice, accessMarks, accessScreen, ownerAccess, type VisibilityData } from '../shell/svelte/src/public-access.ts';

const privatePage: VisibilityData = {
  visibility: 'private', publicState: 'private', olderVersionVisible: false,
  isOwner: true, blocked: false, publicUrl: 'https://example.test/', openEligibility: 'allowed', reasons: [],
};

test('private and feature-disabled rows have no public mark and opening requires confirmation', () => {
  assert.deepEqual(accessMarks({}), []);
  assert.deepEqual(accessMarks(privatePage), []);
  assert.equal(accessChoice(privatePage), 'private');
  assert.equal(accessScreen('neutral', privatePage), 'opening');
  assert.equal(accessScreen('private', privatePage), 'unchanged');
});

test('both public modes select Everyone and closing requires confirmation', () => {
  for (const visibility of ['public', 'neutral'] as const) {
    const open = { ...privatePage, visibility, publicState: 'open' } as const;
    assert.deepEqual(accessMarks(open), ['globe']);
    assert.equal(accessChoice(open), 'neutral');
    assert.equal(accessScreen('private', open), 'closing');
    assert.equal(accessScreen('neutral', open), 'unchanged');
  }
});

test('a check shows a clock until a version is visible', () => {
  const waiting = { ...privatePage, visibility: 'neutral', publicState: 'waiting' } as const;
  assert.deepEqual(accessMarks(waiting), ['clock']);
  assert.deepEqual(accessMarks({ ...waiting, olderVersionVisible: true }), ['globe']);
  assert.equal(accessChoice(waiting), 'neutral');
  assert.equal(accessScreen('private', waiting), 'closing');
});

test('a refusal shows details and preserves the globe while a previous release is visible', () => {
  const refused = { ...privatePage, publicState: 'refused' } as const;
  assert.deepEqual(accessMarks(refused), ['alert']);
  assert.equal(accessChoice(refused), 'private');
  assert.equal(accessScreen('details', refused), 'refused');
  assert.equal(accessScreen('neutral', refused), 'opening');
  const previous = { ...refused, visibility: 'neutral', olderVersionVisible: true } as const;
  assert.deepEqual(accessMarks(previous), ['globe', 'alert']);
  assert.equal(accessChoice(previous), 'neutral');
  const closed = { ...refused, publicClosed: true } as const;
  assert.deepEqual(accessMarks(closed), ['alert']);
  assert.equal(accessScreen('neutral', closed), 'refused');
});

test('account suspension and quota only interrupt a new opening', () => {
  for (const [openEligibility, screen] of [['suspended', 'suspended'], ['limit_exceeded', 'limit']] as const) {
    const restricted = { ...privatePage, openEligibility };
    assert.deepEqual(accessMarks(restricted), []);
    assert.equal(accessScreen('neutral', restricted), screen);
    assert.equal(accessScreen('private', { ...restricted, visibility: 'neutral', publicState: 'open' }), 'closing');
  }
});

test('named readers and blocked owners have no visibility choice', () => {
  assert.equal(ownerAccess(undefined), false);
  assert.equal(ownerAccess(privatePage), true);
  for (const page of [{ ...privatePage, isOwner: false }, { ...privatePage, blocked: true }]) {
    assert.equal(ownerAccess(page), false);
    assert.equal(accessScreen('neutral', page), 'unavailable');
  }
});
