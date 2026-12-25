import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_WORKSTATION_POLICY,
  checkNodeRuntimeVersion,
  isDockerApprovedForRepo,
  loadWorkstationPolicy,
  renderPinnedLauncherScript,
  resolveLaneModel,
} from '../../src/workstation/lane-pilot/index.js';

const temps: string[] = [];
afterEach(() => { while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'lp-pol-')); temps.push(d); return d; };

describe('lane-pilot policy and N2 runtime floor', () => {
  it('returns safe fleet defaults when workstation.json is absent', () => {
    const dir = tmp();
    const res = loadWorkstationPolicy({ path: join(dir, 'missing.json') });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.source).toBe('default');
    expect(res.policy.defaultModels).toEqual({ agy: 'gemini-helium-high', vibe: 'mistral-5-flash' });
    expect(res.policy.gateSlots).toEqual({ agy: 6, vibe: 12, stp: 1 });
    expect(resolveLaneModel(res.policy, 'stp')).toMatchObject({ ok: false });
    expect(resolveLaneModel(res.policy, 'stp', 'Vendor/future-v1')).toEqual({ ok: true, model: 'Vendor/future-v1' });
    expect(res.policy.maxTotalLanes).toBe(32);
    expect(res.policy.dockerApprovedRepos).toEqual([]);
  });

  it('refuses group/world-readable workstation.json and loads owner-only 0600', () => {
    const dir = tmp(), p = join(dir, 'workstation.json');
    writeFileSync(p, JSON.stringify({ dockerApprovedRepos: ['/repo/a'], ownerName: 'Owner', ownerEmail: 'o@example.com' }));
    chmodSync(p, 0o644);
    const bad = loadWorkstationPolicy({ path: p });
    expect(bad.ok).toBe(false);
    chmodSync(p, 0o600);
    const ok = loadWorkstationPolicy({ path: p });
    expect(ok.ok).toBe(true);
    if (!ok.ok) return;
    expect(isDockerApprovedForRepo(ok.policy, '/repo/a')).toBe('workstation-policy:/repo/a');
    expect(isDockerApprovedForRepo(ok.policy, '/repo/b')).toBeUndefined();
  });

  it('resolves aliases and refuses unlisted models with zero fallback', () => {
    expect(resolveLaneModel(DEFAULT_WORKSTATION_POLICY, 'agy', 'helium')).toEqual({ ok: true, model: 'gemini-helium-high' });
    expect(resolveLaneModel(DEFAULT_WORKSTATION_POLICY, 'vibe', 'mistral-flash', 'high')).toEqual({
      ok: true, model: 'mistral-5-flash', effort: 'high',
    });
    const argon = resolveLaneModel(DEFAULT_WORKSTATION_POLICY, 'agy', 'argon');
    expect(argon.ok).toBe(false);
    if (!argon.ok) expect(argon.code).toBe('lane-model-not-allowed');
  });

  it('AT-N2: enforces Node >=24.15.0 <25 || >=25.9.0 and renders pinned launcher', () => {
    expect(checkNodeRuntimeVersion('22.22.1').ok).toBe(false);
    expect(checkNodeRuntimeVersion('24.14.9').ok).toBe(false);
    expect(checkNodeRuntimeVersion('24.15.0').ok).toBe(true);
    expect(checkNodeRuntimeVersion('24.18.0').ok).toBe(true);
    expect(checkNodeRuntimeVersion('25.8.0').ok).toBe(false);
    expect(checkNodeRuntimeVersion('25.9.0').ok).toBe(true);
    expect(checkNodeRuntimeVersion('26.0.0').ok).toBe(true);
    const script = renderPinnedLauncherScript('/opt/node24/bin/node', '/opt/cm/cli.js');
    expect(script).toContain("exec '/opt/node24/bin/node' '/opt/cm/cli.js' \"$@\"");
  });
});
