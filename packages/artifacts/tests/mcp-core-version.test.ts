/**
 * The packed-consumer probe compares the exported provider version with the
 * published `version`, so a release bump that skips this constant only turns
 * the static-package qualification lane red after packing. Tying them here
 * makes the same defect fail in the ordinary test run.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ARTIFACTS_PROVIDER_VERSION } from '../src/mcp-core.js';

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  version: string;
};

describe('provider version', () => {
  it('announces the published package version', () => {
    expect(ARTIFACTS_PROVIDER_VERSION).toBe(manifest.version);
  });
});
