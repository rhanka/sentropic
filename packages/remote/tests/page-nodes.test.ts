import assert from 'node:assert/strict';
import { test } from 'node:test';
import { browserFixture } from './fixtures/ui/browser.ts';
import { same, sameAll } from './fixtures/ui/same.ts';

test('a comparison of two nodes still fails, names them and prints nothing else of the page', (t) => {
  const { root, window } = browserFixture();
  t.after(() => window.happyDOM.close());
  root.innerHTML = '<button aria-label="Close">x</button><p>Weekly report</p><p>Weekly report</p>';
  const [button, first, second] = root.children;
  const says = (run: () => void) => {
    try { run(); } catch (error) { return (error as Error).message; }
    return assert.fail('nothing failed');
  };
  same(first, first);
  same(root.querySelector('img'), null);
  assert.equal(says(() => same(first, null)), 'the same node: <p> Weekly report, expected null');
  assert.equal(says(() => same(null, button, 'the way out')), 'the way out: null, expected <button> Close');
  assert.equal(says(() => same(undefined, null)), 'the same node: undefined, expected null');
  assert.match(says(() => same(first, second)), /^the same node/, 'the same words are not the same node');

  sameAll([first, second], [first, second]);
  assert.match(says(() => sameAll([first, second], [second, first])), /^the same node/);
  for (const other of [[first], [first, second, button], []]) {
    const message = says(() => sameAll([first, second], other));
    assert.ok(message.length < 400 && !message.includes('ownerDocument'), message.slice(0, 400));
  }
});
