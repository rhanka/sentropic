import { listObjectiveLoopsWithDiagnostics } from '../local/h2a/runtime/loop/index.js';
import { loopAttendance } from '../local/h2a/runtime/loop/supervisor.js';
import type { Loop } from './pane.js';

/** One lazy scan per poll. A partial inventory cannot prove absence. */
export function readLoops(root: string, env: NodeJS.ProcessEnv, now: number) {
  const byInstance = new Map<string, Loop>();
  let scanned = false;
  let complete = false;
  return (instance?: string): Loop | undefined => {
    if (!scanned) {
      scanned = true;
      try {
        const { loops, warnings } = listObjectiveLoopsWithDiagnostics(root);
        complete = !warnings.length;
        for (const loop of loops) {
          if (!loop.id) { complete = false; continue; }
          const attendance = loopAttendance(root, loop, env, now);
          const suspended = ['blocked', 'stalled', 'degraded'].includes(loop.status) || attendance === 'unattended';
          if (!suspended && attendance !== 'attended') continue;
          for (const { h2aInstance: id, status } of loop.agents) {
            if (typeof id !== 'string' || !id || ['done', 'dead', 'failed', 'cancelled'].includes(status)) continue;
            if (byInstance.get(id) !== 'suspended') byInstance.set(id, suspended ? 'suspended' : 'armed');
          }
        }
      } catch { complete = false; /* No negative evidence from an unreadable store. */ }
    }
    if (!instance) return complete && !byInstance.size ? 'none' : undefined;
    return byInstance.get(instance) ?? (complete ? 'none' : undefined);
  };
}
