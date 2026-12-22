// The running lanes of one workspace, from the lane-pilot receipts. A receipt
// stays "running" when its supervisor dies, so the state is given only while
// that process exists.
import type { LanePilotPort } from '../workstation/lane-pilot/types.js';
import { unknownSource, type RecallLane, type RecallSource } from '../memory/recall-view.js';

const FINISHED: ReadonlySet<string> = new Set(['done', 'failed', 'stalled']);

const processExists = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
};

export const readLanesSlice = async (options: {
  readonly fleet: Pick<LanePilotPort, 'readFleetStatus'>;
  /** Lanes of any other repository are left out, their number included. */
  readonly repoRoot: string;
  readonly isAlive?: (pid: number) => boolean;
}): Promise<RecallSource<readonly RecallLane[]>> => {
  const isAlive = options.isAlive ?? processExists;
  try {
    const { lanes } = await options.fleet.readFleetStatus();
    return { state: 'read', value: lanes
      .filter((lane) => lane?.authorizedRepoRoot === options.repoRoot && !FINISHED.has(lane.state))
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .map((lane) => ({ runId: lane.runId, name: lane.laneName, cli: lane.profile, startedAt: lane.startedAt,
        state: isAlive(lane.supervisorPid) ? lane.state : 'unknown, supervisor not found' })) };
  } catch {
    return unknownSource('failed');
  }
};
