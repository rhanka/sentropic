import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { loadReaderAgent, readerAgentArtifact, verifyReaderAgent } from '../server/reader-agent-pin.ts';
import { readerAgentPath, readerAgentPayload, readerAgentSrcTag, readerAgentUnsafe } from '../server/reader-agent-payload.ts';

// Mirrors the pin in server/router.ts; the two must move together (DESIGN §4.1 update path).
const routerPin = readFileSync(new URL('../server/router.ts', import.meta.url), 'utf8')
  .match(/const readerAgentDigest = '([0-9a-f]{64})';/)?.[1];
const pin = routerPin ?? '';
const pinned = loadReaderAgent(pin);
const packageJson = new URL('../node_modules/@sentropic/design-system-review-core/package.json', import.meta.url);

test('the selection companion retains strict mode without build paths', () => {
  const script = readFileSync(new URL('../dist/selection.js', import.meta.url), 'utf8');
  assert.match(script, /^"use strict";/);
  assert.doesNotMatch(script, /(?:node_modules|shell\/svelte|core\/src)\//);
});

test('the served agent is the pinned 0.2.2 artifact, and the startup check guards it', () => {
  assert.equal(pinned.sha256, routerPin);
  assert.equal(pinned.bytes.length, readerAgentArtifact.bytes);
  assert.equal(JSON.parse(readFileSync(packageJson, 'utf8')).version, readerAgentArtifact.version);
  assert.throws(() => verifyReaderAgent(Buffer.from('changed agent'), pin), /digest mismatch/i);
  assert.deepEqual(verifyReaderAgent(pinned.bytes, pinned.sha256), pinned);
});

test('the pinned bytes carry no sequence that can leave or re-open an inline script element', () => {
  const text = pinned.bytes.toString('latin1');
  assert.match(text, /^[\x00-\x7f]*$/);
  assert.equal(readerAgentUnsafe(pinned.bytes), false);
  for (const sequence of ['</script', '<script', '<!--']) {
    const planted = Buffer.from(`${text.slice(0, 32)}${sequence.toUpperCase()}${text.slice(32)}`, 'latin1');
    assert.equal(readerAgentUnsafe(planted), true, `planted ${sequence} must be caught`);
  }
});

test('both payload forms are exact and the inline wire slice is the startup buffer', () => {
  assert.equal(readerAgentSrcTag, `<script defer src="${readerAgentPath}"></script>`);
  assert.equal(readerAgentPayload(pinned, 'src'), readerAgentSrcTag);
  const inline = readerAgentPayload(pinned, 'inline');
  assert.deepEqual([inline.slice(0, 8), inline.slice(-9)], ['<script>', '</script>']);
  const slice = Buffer.from(inline.slice(8, -9), 'utf8');
  assert.deepEqual(slice, pinned.bytes);
  assert.equal(createHash('sha256').update(slice).digest('hex'), routerPin);
});
