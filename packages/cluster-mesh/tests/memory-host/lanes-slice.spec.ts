import { describe, expect, it } from 'vitest';
import { readLanesSlice } from '../../src/memory-host/lanes-slice.js';
import type { FleetStatusSnapshot, LaneOwnershipManifest } from '../../src/workstation/lane-pilot/types.js';

const lane = (runId: string, extra: Partial<LaneOwnershipManifest> = {}): LaneOwnershipManifest => ({
  schema: 'h2a.lane-ownership.v1', runId, laneName: `lane-${runId}`, conductor: 'demo', profile: 'vibe', worktree: '/demo/repo/tmp/w', authorizedRepoRoot: '/demo/repo',
  slice: 'h2a-agents-lanes.slice', supervisorPid: 10, state: 'running', allowDocker: false, composeProjects: [], runTmp: '/demo/t', resultPath: '/demo/r',
  doneFile: '/demo/d', startedAt: '2026-12-22T13:00:00.000Z', ...extra });
const read = (lanes: readonly unknown[], isAlive: (pid: number) => boolean = () => true) => readLanesSlice({ repoRoot: '/demo/repo', isAlive,
  fleet: { readFleetStatus: async () => ({ lanes }) as unknown as FleetStatusSnapshot } });

describe('lanes slice', () => {
  it('should list the running lanes of this workspace, newest first', async () => {
    expect(await read([lane('a'), lane('b', { startedAt: '2026-12-22T13:30:00.000Z', state: 'queued', profile: 'agy' }), lane('done', { state: 'done' }),
      lane('failed', { state: 'failed' }), lane('stalled', { state: 'stalled' }), lane('client', { authorizedRepoRoot: '/demo/client' })])).toEqual({ state: 'read', value: [
      { runId: 'b', name: 'lane-b', cli: 'agy', state: 'queued', startedAt: '2026-12-22T13:30:00.000Z' },
      { runId: 'a', name: 'lane-a', cli: 'vibe', state: 'running', startedAt: '2026-12-22T13:00:00.000Z' }] });
  });

  it('should not call a lane running when its supervisor is gone', async () => {
    expect(await read([lane('a')], () => false)).toMatchObject({ state: 'read', value: [{ runId: 'a', state: 'unknown, supervisor not found' }] });
  });

  it('should skip a receipt it cannot read and say unknown when the fleet cannot be read', async () => {
    expect(await read([null, {}, lane('a')])).toMatchObject({ value: [{ runId: 'a' }] });
    expect(await readLanesSlice({ repoRoot: '/demo/repo', fleet: { readFleetStatus: async () => { throw new Error('private path'); } } }))
      .toEqual({ state: 'unknown', reason: 'failed' });
  });
});
