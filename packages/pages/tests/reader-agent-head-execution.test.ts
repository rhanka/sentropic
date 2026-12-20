import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { loadReaderAgent } from '../server/reader-agent-pin.ts';
import { readerAgentPayload } from '../server/reader-agent-payload.ts';

// T3 core (DESIGN §7, §4.1): the real pinned bytes, spliced as the INLINE unit in a <head>, run
// in a real engine against a page stub that counts DOM reads and records the installed observer.
const pinned = loadReaderAgent(readFileSync(new URL('../server/router.ts', import.meta.url), 'utf8')
  .match(/const readerAgentDigest = '([0-9a-f]{64})';/)?.[1] ?? '');
const inline = readerAgentPayload(pinned, 'inline').slice('<script>'.length, -'</script>'.length);

function page(readyState: string, source = inline) {
  const listeners = new Map<string, (() => void)[]>();
  const observers: unknown[] = [];
  let reads = 0;
  const document = {
    readyState,
    get documentElement() { reads += 1; return document; },
    addEventListener(type: string, listener: () => void) { listeners.set(type, [...(listeners.get(type) ?? []), listener]); },
    removeEventListener() {},
    querySelector() { reads += 1; return null; },
    createTreeWalker() { reads += 1; return { nextNode: () => null }; },
    setInterval: () => setInterval(() => {}, 1_000).unref(),
    clearInterval,
  };
  const window = {
    document, parent: null, innerWidth: 1024, innerHeight: 768,
    addEventListener() {}, removeEventListener() {}, requestAnimationFrame: () => 0, cancelAnimationFrame() {},
    setInterval: document.setInterval, clearInterval,
    MutationObserver: class { observe(observed: unknown) { observers.push(observed); } disconnect() {} takeRecords() { return []; } },
    Element: class {},
  };
  return { document, listeners, observers, reads: () => reads,
    run: () => new Function('window', 'document', `with (window) { ${source} }`)(window, document) };
}

test('evaluating the pinned bytes in <head> initializes nothing before DOMContentLoaded', () => {
  const deferred = page('loading');
  deferred.run();
  assert.deepEqual([deferred.reads(), deferred.observers.length], [0, 0]);
  assert.equal(deferred.listeners.get('DOMContentLoaded')?.length, 1);
  assert.equal(deferred.listeners.get('load'), undefined);
  for (const listener of deferred.listeners.get('DOMContentLoaded') ?? []) listener();
  for (const listener of deferred.listeners.get('DOMContentLoaded') ?? []) listener();
  assert.deepEqual(deferred.observers, [deferred.document]);
});

test('the harness catches an agent that initializes at evaluation time', () => {
  const eager = 'window.MutationObserver && new MutationObserver(() => {}).observe(document, {});';
  const { listeners, observers, run } = page('loading', eager);
  run();
  assert.equal(observers.length, 1);
  assert.deepEqual(listeners.get('DOMContentLoaded'), undefined);
});

test('the deferred initialisation runs at once when the document is already parsed', () => {
  for (const readyState of ['interactive', 'complete']) {
    const early = page(readyState);
    early.run();
    assert.deepEqual(early.observers, [early.document], `readyState ${readyState} initialises without waiting`);
    assert.equal(early.listeners.get('DOMContentLoaded'), undefined);
  }
});
