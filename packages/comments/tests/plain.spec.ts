import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

import { AUTHENTICATED_HUMAN_ATTRIBUTION, PLAIN_BODY_CODEC_V1 } from '../src/index.js';

const specDigest = 'd95074f7f1d985e67088a49cc60808997bbc8b54c430ed2f25c43448f43f7fa5';

it('exports the canonical plain-v1 body codec', () => {
  expect(PLAIN_BODY_CODEC_V1).toStrictEqual({
    format: 'plain',
    codecId: 'plain-v1',
    specDigest,
    extensions: [],
  });
});

it('exports the authenticated human attribution', () => {
  expect(AUTHENTICATED_HUMAN_ATTRIBUTION).toStrictEqual({
    variant: 'human',
    assertionClass: 'self-declared',
    evidence: 'user-account',
  });
});

it('freezes both descriptors and the extensions array', () => {
  expect(PLAIN_BODY_CODEC_V1).toBeDefined();
  expect(AUTHENTICATED_HUMAN_ATTRIBUTION).toBeDefined();
  expect(Object.isFrozen(PLAIN_BODY_CODEC_V1)).toBe(true);
  expect(Object.isFrozen(PLAIN_BODY_CODEC_V1.extensions)).toBe(true);
  expect(Object.isFrozen(AUTHENTICATED_HUMAN_ATTRIBUTION)).toBe(true);
});

it('pins the SHA-256 of the exact plain-v1 specification bytes', () => {
  expect(PLAIN_BODY_CODEC_V1).toBeDefined();
  const bytes = readFileSync(new URL('../spec/plain-v1.txt', import.meta.url));
  const digest = createHash('sha256').update(bytes).digest('hex');
  expect(digest).toBe(specDigest);
  expect(PLAIN_BODY_CODEC_V1.specDigest).toBe(digest);
});
