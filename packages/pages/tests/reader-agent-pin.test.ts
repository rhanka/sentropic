import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { loadReaderAgent, readerAgentArtifact, verifyReaderAgent } from '../server/reader-agent-pin.ts';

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

