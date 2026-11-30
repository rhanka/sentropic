import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { displayRole, rowsForScope, type PaneFixture, type PaneScope } from '../src/pane/types.js';

function repoRoot(): string {
  let dir = process.cwd();
  for (let i = 0; i < 8; i++) {
    if (fs.existsSync(path.join(dir, 'ui')) && fs.existsSync(path.join(dir, 'packages'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(process.cwd(), '..', '..');
}
const data = JSON.parse(fs.readFileSync(path.join(repoRoot(), 'spec/fixtures/chat-pane/r4.json'), 'utf8')) as PaneFixture;
const P = { infra: '01J9Z000000000000000000001', sent: '01J9Z000000000000000000002', labA: '01J9Z000000000000000000003', labB: '01J9Z000000000000000000004', autres: '01J9Z000000000000000000005', vide: '01J9Z000000000000000000006' };
const ids = (s: PaneScope, tab: 'decisions' | 'tracking'): string[] => rowsForScope(data, s, tab).map((r) => r.id);
const pf = (u: string): PaneScope => ({ kind: 'portfolio', portfolioUlid: u });
const ws = (t: string, w: string): PaneScope => ({ kind: 'workspace', tenantId: t, workspaceId: w });
const ag = (t: string, w: string, a: string): PaneScope => ({ kind: 'agent', tenantId: t, workspaceId: w, agentRef: a });

describe('pane r4 — frozen identity/scope vector', () => {
  it('maps portfolio/workspace/agent scopes to exact decision rows', () => {
    expect(ids(pf(P.infra), 'decisions')).toEqual(['dA', 'dB', 'dG', 'dW', 'dP', 'dS', 'dN', 'dJ']);
    expect(ids(ws('t1', 'w-opendb'), 'decisions')).toEqual(['dA', 'dB', 'dW', 'dS']);
    expect(ids(ag('t1', 'w-opendb', 'agent-a'), 'decisions')).toEqual(['dA', 'dS']);
    expect(ids(ag('t1', 'w-opendb', 'agent-b'), 'decisions')).toEqual(['dB']);
    expect(ids(pf(P.sent), 'decisions')).toEqual(['dH', 'dJ']);
  });
  it('maps the same scope vector on the tracking tab', () => {
    expect(ids(pf(P.infra), 'tracking')).toEqual(['tA', 'tB', 'tG', 'tW', 'tP', 'tS', 'tJ']);
    expect(ids(ws('t1', 'w-opendb'), 'tracking')).toEqual(['tA', 'tB', 'tW', 'tS']);
    expect(ids(ag('t1', 'w-opendb', 'agent-a'), 'tracking')).toEqual(['tA', 'tS']);
    expect(ids(pf(P.sent), 'tracking')).toEqual(['tH', 'tJ']);
  });
  it('holds owned-only rows out of agent scopes and lists a shared objective once', () => {
    expect(ids(ag('t1', 'w-opendb', 'agent-a'), 'decisions')).toEqual(['dA', 'dS']);
    expect(ids(pf(P.infra), 'decisions').filter((id) => id === 'dS')).toHaveLength(1);
    expect(ids(ws('t1', 'w-norepo'), 'decisions')).toEqual(['dN']);
  });
  it('routes workspace and portfolio scope through the shared attribution set', () => {
    expect(ids(ws('t1', 'w-graphlm'), 'decisions')).toEqual(['dG', 'dS', 'dJ']);
    expect(ids(ws('t1', 'w-graphlm'), 'tracking')).toEqual(['tG', 'tS', 'tJ']);
    expect(ids(ws('t1', 'w-h2a'), 'decisions')).toEqual(['dH', 'dJ']);
    expect(ids(ag('t1', 'w-graphlm', 'agent-g'), 'decisions')).toEqual(['dG', 'dS', 'dJ']);
    expect(ids(pf(P.infra), 'decisions')).toContain('dJ');
    expect(ids(pf(P.infra), 'tracking')).toContain('tJ');
  });
  it('selects duplicate titles by ULID and isolates the same-named actor of another tenant', () => {
    expect(ids(pf(P.labA), 'decisions')).toEqual(['dLabA']);
    expect(ids(pf(P.labB), 'decisions')).toEqual(['dLabB']);
    expect(ids(ag('t2', 'w-opendb', 'agent-b'), 'decisions')).toEqual(['dX']);
    expect(ids(ag('t1', 'w-opendb', 'agent-b'), 'decisions')).not.toContain('dX');
    expect(ids(ws('t1', 'w-opendb'), 'decisions')).not.toContain('dX');
  });
  it('keeps closed and empty portfolios visible, and ULIDs opaque', () => {
    expect(ids(pf(P.autres), 'decisions')).toEqual(['dDup1', 'dDup2']);
    expect(ids(pf(P.vide), 'decisions')).toEqual([]);
    expect(ids(pf(P.vide), 'tracking')).toEqual([]);
    for (const p of data.portfolios) expect(p.ulid).toMatch(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
  });
  it('resolves roles from the workspace conductor declaration first, agent fallback last', () => {
    const byRef = new Map(data.agents.map((a) => [`${a.tenantId}/${a.workspaceId}/${a.ref}`, a]));
    const byWs = new Map(data.workspaces.map((w) => [`${w.tenantId}/${w.workspaceId}`, w]));
    expect(displayRole(byRef.get('t1/w-opendb/agent-a')!, byWs.get('t1/w-opendb')!)).toBe('conductor');
    expect(displayRole(byRef.get('t1/w-opendb/agent-b')!, byWs.get('t1/w-opendb')!)).toBe('builder');
    expect(displayRole(byRef.get('t1/w-graphlm/agent-g')!, byWs.get('t1/w-graphlm')!)).toBe('agent');
  });
});
