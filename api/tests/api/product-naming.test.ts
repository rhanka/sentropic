import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

import { describe, expect, it } from 'vitest';

describe('naming conformity', () => {
  const ROOT = new URL('../../../', import.meta.url).pathname;
  // Assembled from parts so this assertion does not match its own source.
  const FORBIDDEN = [`h2a${' sentropic'}`, `--${'federation'}`];

  const files = (dir: string, found: string[] = []): string[] => {
    for (const entry of readdirSync(dir)) {
      if (entry === 'node_modules' || entry === 'dist' || entry === '.git') continue;
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) files(full, found);
      else if (/\.(?:ts|tsx|mjs|js|json|md)$/u.test(entry)) found.push(full);
    }
    return found;
  };

  it('has zero occurrences of the retired spellings across CLI5 code and fixtures', () => {
    const roots = ['api/src', 'api/tests'].map(dir => join(ROOT, dir));
    const offenders: string[] = [];
    for (const file of roots.flatMap((dir) => files(dir))) {
      const text = readFileSync(file, 'utf8');
      for (const pattern of FORBIDDEN) {
        if (text.includes(pattern)) offenders.push(`${relative(ROOT, file)}: ${pattern}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
