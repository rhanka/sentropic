// T6: every vector of the contract, one test each.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { answerOf, ask, CONTRACT, REFUSAL, same, served, unchanged } from './lib.mjs';
import { FILES, PAGES } from './pages.mjs';

for (const vector of CONTRACT.vectors) {
  test(`T6 ${vector.id}: ${vector.expect}`, async (t) => {
    const answer = answerOf(vector), got = await ask(`/vector/${vector.id}`, { method: answer.method });
    if (answer.method === 'HEAD') { assert.equal(got.body, ''); got.body = vector.expect === 'refused' ? REFUSAL.body : answer.body; }
    if (vector.expect === 'unchanged') return same(got, unchanged(answer));
    if (vector.expect === 'file') return same(got, served(answer.headers, vector.yes === 'page' ? PAGES['page.html'].html : FILES['file.txt']));
    // The reason of the rule on public names: what nginx kept is shown, and nothing else may differ from the refusal.
    const forbidden = vector.id.startsWith('bad-public-') && Object.keys(vector.set)[0].toLowerCase();
    const without = (lines) => lines.filter((line) => !forbidden || !line.startsWith(`${forbidden}:`));
    if (forbidden) {
      const value = Object.values(vector.set)[0];
      const kept = { 'content-type': ['content-type: application/json; charset=utf-8'], 'cache-control': ['cache-control: no-store', `cache-control: ${value}`] }[forbidden];
      assert.deepEqual(got.lines.filter((line) => line.startsWith(`${forbidden}:`)), kept ?? [`${forbidden}: ${value}`], vector.id);
    }
    return same({ ...got, lines: without(got.lines) }, { ...REFUSAL, lines: without(REFUSAL.lines) });
  });
}
