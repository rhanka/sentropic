import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const specPath = resolve(process.cwd(), '../spec/CLI5_PRODUCT.md');
const toSlug = (heading: string) =>
  heading.toLowerCase().replace(/[^a-z0-9\s-]/gu, '').trim().replace(/\s+/gu, '-');

describe('CLI5_PRODUCT.md SLOC Amendment D06-bis', () => {
  it('cli5_product_spec_declares_d06_bis_sloc_amendment_and_o3_wall', () => {
    const content = readFileSync(specPath, 'utf8');
    const normalized = content.replace(/\s+/gu, ' ');
    expect(content).toContain('### Permanent SLOC series (Amendment D06-bis)');
    expect(normalized).toContain('supersedes `AGENT-STATS-CM r3` D06');
    expect(normalized).toContain('sloc-rules/1');
    expect(normalized).toContain('cm_live_sloc_*');
    expect(normalized).toContain('control.live_git_sloc_*');
    expect(normalized).toContain('LIVE_GENERATION_DESCRIPTOR_DIGEST');
    expect(normalized).toContain('zero agent transcripts');
    expect(normalized).toContain('zero author leaderboards');
    expect(normalized).toContain('dirtyIncluded: false');
  });

  it('hosted_git_live_route_table_links_to_d06_bis_heading_slug', () => {
    const content = readFileSync(specPath, 'utf8');
    const hostedStart = content.indexOf('## Hosted Git Live');
    expect(hostedStart).toBeGreaterThan(-1);
    const amendmentHeading = 'Permanent SLOC series (Amendment D06-bis)';
    const headingSlug = toSlug(amendmentHeading);
    expect(headingSlug).toBe('permanent-sloc-series-amendment-d06-bis');
    const amendmentStart = content.indexOf(`### ${amendmentHeading}`, hostedStart);
    expect(amendmentStart).toBeGreaterThan(hostedStart);

    const routeTableBlock = content.slice(hostedStart, content.indexOf('\nIdentify a worktree', hostedStart));
    expect(routeTableBlock).toContain(`[Amendment D06-bis](#${headingSlug})`);
  });
});
