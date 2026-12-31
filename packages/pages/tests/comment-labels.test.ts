import assert from 'node:assert/strict';
import { test } from 'node:test';

const { requireTranslated } = await import(new URL('../shell/svelte/comment-labels.mjs', import.meta.url).href);
const { defaultReviewLabels, REVIEW_LABELS_FR } = await import(
  new URL('../node_modules/@sentropic/design-system-svelte/dist/review-labels.js', import.meta.url).href);

test('the build requires a French label for every comment control, filter and announcement', () => {
  requireTranslated();
  for (const key of Object.keys(defaultReviewLabels)) {
    assert.throws(() => requireTranslated(defaultReviewLabels, {...REVIEW_LABELS_FR,[key]:undefined}),new RegExp(key));
  }
});

test('the build stops on changed reader actions or a new untranslated control', () => {
  for (const key of ['panelTitle','panelAllThreads','editComment','deleteComment','resolve','reopen','save','replySubmit','cancel']) {
    assert.throws(() => requireTranslated({...defaultReviewLabels,[key]:'changed'}),new RegExp(key));
    assert.throws(() => requireTranslated(defaultReviewLabels,{...REVIEW_LABELS_FR,[key]:'changed'}),new RegExp(key));
  }
  assert.throws(() => requireTranslated({...defaultReviewLabels, extra:'Unexpected'}),/extra/);
});

test('origin labels distinguish people, unknown origin and approvals in both languages', async t => {
  const before = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => null } });
  t.after(() => {
    if (before) Object.defineProperty(globalThis, 'localStorage', before);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });
  const { commentAgentLabel: agentLabel, commentOriginLabel: label, commentApprovalLabels } =
    await import('../shell/svelte/src/comment-labels.ts');
  const approval = { by: 'author', at: new Date(2026, 11, 28, 17, 41).toISOString(), sameText: true };
  assert.equal(label('page', null, '', '', 'fr'), undefined);
  assert.deepEqual(label(undefined, null, '', '', 'fr'), { text: 'Origine inconnue' });
  assert.deepEqual(label('unknown', null, '', '', 'en'), { text: 'Unknown origin' });
  assert.deepEqual(label('ai', null, 'Maya', '', 'fr'),
    { text: 'Agent de Maya \u00b7 non validé', title: 'Écrit par une IA, pas encore validé' });
  assert.deepEqual(label('ai', null, 'Maya', '', 'en'),
    { text: 'Maya\u2019s agent \u00b7 not approved', title: 'Written by an AI, not approved yet' });
  assert.deepEqual(label('ai', null, 'Moi', 'reader', 'fr'),
    { text: 'Ton agent \u00b7 non validé', title: 'Écrit par une IA, pas encore validé' });
  assert.deepEqual(label('ai', null, 'You', 'reader', 'en'),
    { text: 'Your agent \u00b7 not approved', title: 'Written by an AI, not approved yet' });
  assert.deepEqual(label('ai_approved', approval, 'Maya', 'author', 'fr'), {
    text: 'Agent de Maya', title: 'Écrit par une IA, validé par toi le 28 déc. à 17:41',
  });
  assert.deepEqual(label('ai_approved', { ...approval, sameText: false }, 'Maya', 'guest', 'en'), {
    text: 'Maya\u2019s agent',
    title: 'Written by an AI, edited and approved by Maya on Dec 28 at 5:41 PM',
  });
  // The signature of an agent-written message is the agent, approved or not:
  // « Moi » belongs only to messages the person wrote.
  assert.equal(agentLabel('ai', 'Lina Roche', 'fr'), 'Agent de Lina Roche');
  assert.equal(agentLabel('ai', 'Lina Roche', 'en'), 'Lina Roche\u2019s agent');
  assert.equal(agentLabel('ai_approved', 'Lina Roche', 'fr'), 'Agent de Lina Roche');
  assert.equal(agentLabel('ai', 'Moi', 'fr'), 'Ton agent');
  assert.equal(agentLabel('ai', '', 'en'), 'Agent');
  assert.equal(agentLabel('page', 'Lina Roche', 'fr'), undefined);
  assert.equal(agentLabel(undefined, 'Lina Roche', 'en'), undefined);
  const morning = new Date(2026, 11, 28, 9, 14, 27).toISOString();
  const fr = commentApprovalLabels('fr', morning);
  const en = commentApprovalLabels('en', morning);
  assert.equal(fr.name, 'Valider le commentaire du 28 déc. à 09:14:27');
  assert.equal(en.name, 'Confirm the comment of Dec 28 at 9:14:27 AM');
  assert.equal(fr.hiddenCharacters, 'Ce texte contient des caractères invisibles. Réécris-le pour le valider.');
  assert.equal('help' in fr, false, 'the opposed buttons carry no sentence of their own');
  assert.equal(en.hiddenCharacters, 'This text contains invisible characters. Rewrite it to approve it.');
});
