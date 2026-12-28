import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// Reader.svelte has no node-level component harness (the browser cases are
// replayed by the design-system session), so this pins the exact guard the
// receipt shortcut needs: skipping the relist is only safe once a listing
// has succeeded in this session. Without it, a comment posted after a
// failed first listing is saved but the panel never opens to show it.
test('the receipt shortcut in writeComment is skipped until a listing succeeded', () => {
  const source = readFileSync(new URL('../shell/svelte/src/Reader.svelte', import.meta.url), 'utf8');
  assert.match(source, /if \(row\) \{[\s\S]*?if \(commentsListed\) return;/,
    'receipt path must relist when no listing has succeeded yet');
  assert.doesNotMatch(source, /comments = \[\.\.\.comments\.filter\(item=>item\.id !== row\.id\),row\];\s*return;/,
    'receipt path must not return unconditionally after appending the row');
});
