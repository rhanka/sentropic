/**
 * D1 guard (F5 / P12): every deep specifier the h2a thin consumer imports
 * (`@sentropic/cluster-mesh/workstation/local/h2a/<stem>`, rhanka/h2a
 * `feat/thin-h2a-p9`, frozen in fixtures/thin-h2a-imports.json) must be an
 * enumerated export stem, and every stem must resolve to one source file.
 * Exports may be a superset of the frozen imports.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = join(here, '..', '..');
const deepExports = (await import('../../scripts/h2a-deep-exports.mjs')) as any;

describe('h2a deep exports vs thin-host imports (D1)', () => {
  it('exports every stem the thin host imports', () => {
    const frozen = JSON.parse(readFileSync(join(here, 'fixtures', 'thin-h2a-imports.json'), 'utf8')) as { stems: string[] };
    const stems = new Set<string>(deepExports.H2A_DEEP_EXPORT_STEMS);
    // N2 (P13): frozen from rhanka/h2a 1b93d8503 (247 stems); bump this
    // pin only together with a fixture regeneration from a named commit.
    expect(frozen.stems.length).toBe(247);
    const missing = frozen.stems.filter((s) => !stems.has(s));
    expect(missing).toEqual([]);
  });

  it('includes the rc.17 seat-conductor modules (D1)', () => {
    expect(deepExports.H2A_DEEP_EXPORT_STEMS).toContain('runtime/governance/seat-conductor');
    expect(deepExports.H2A_DEEP_EXPORT_STEMS).toContain('runtime/governance/seat-conductor-run');
  });

  it('every stem resolves to exactly one source module', () => {
    for (const stem of deepExports.H2A_DEEP_EXPORT_STEMS as string[]) {
      const hits = ['.ts', '.js', '.mjs'].filter((ext) =>
        existsSync(join(packageRoot, 'src/workstation/local/h2a', stem + ext)));
      expect(hits, stem).toHaveLength(1);
    }
  });
});
