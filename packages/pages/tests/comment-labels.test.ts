import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const { requireTranslated, translateComments } = await import(new URL('../shell/svelte/comment-labels.mjs', import.meta.url).href);
const dist = new URL('../node_modules/@sentropic/design-system-svelte/dist/', import.meta.url);
const names = ['CommentLayer', 'ThreadPanel', 'OrphanList', 'CommentAuthorship', 'CommentComposer', 'CommentThread'].map((name) => name + '.svelte');
const source = (name: string) => readFileSync(new URL(name, dist), 'utf8');

test('the build stops when a design-system comment component is not in it', () => {
  const translated = new Set<string>();
  for (const name of names) assert.notEqual(translateComments(new URL(name, dist).pathname, source(name), translated), source(name), name);
  requireTranslated(translated);
  translated.delete('OrphanList.svelte');
  // A component that moved is no longer recognised, and is not translated.
  translateComments(new URL('review/OrphanList.svelte', dist).pathname, source('OrphanList.svelte'), translated);
  assert.throws(() => requireTranslated(translated), /OrphanList\.svelte not found/);
});

test('the build stops when a default English wording or a filter changes', () => {
  for (const [name, before, after] of [
    ['CommentComposer.svelte', 'placeholder = "Add a comment…"', 'placeholder = "Write a comment…"'],
    ['CommentComposer.svelte', 'label = "Comment body"', 'label = "Comment text"'],
    ['CommentComposer.svelte', 'cancelLabel = "Cancel"', 'cancelLabel = "Dismiss"'],
    ['CommentComposer.svelte', 'submitLabel = "Comment"', 'submitLabel = "Send"'],
    ['OrphanList.svelte', 'heading = "No longer attached"', 'heading = "Detached"'],
    ['ThreadPanel.svelte', 'title = "Comments"', 'title = "Threads"'],
    ['ThreadPanel.svelte', '    { id: "mine", label: "Mine" },\n', '    { id: "mine", label: "Mine" },\n    { id: "agents", label: "Agents" },\n'],
  ]) {
    const code = source(name);
    assert.ok(code.includes(before), before);
    assert.throws(() => translateComments(new URL(name, dist).pathname, code.replace(before, after), new Set()),
      new RegExp('Recheck the comment labels of ' + name), after);
  }
});
