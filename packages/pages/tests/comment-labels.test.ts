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
