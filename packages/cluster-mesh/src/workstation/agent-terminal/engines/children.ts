import { readdirSync, readFileSync } from 'node:fs';
import { setTimeout as pause } from 'node:timers/promises';
import { statOf } from '../hands/process.js';

/** Signal a new process group only. On Linux also follow children that created their own groups. */
export function children(pid: number | undefined) {
  const detached = new Map<number, string>();
  const group = (how: NodeJS.Signals | 0) => {
    if (!pid || pid <= 1) return false;
    try { return process.kill(-pid, how); } catch { return false; }
  };
  function collect(parent: number) {
    const tasks = `/proc/${parent}/task`;
    try {
      for (const thread of readdirSync(tasks)) {
        const list = readFileSync(`${tasks}/${thread}/children`, 'utf8');
        for (const child of list.trim().split(/\s+/).map(Number)) {
          if (child <= 1 || detached.has(child)) continue;
          const stat = statOf(child);
          if (!stat || stat.dead) continue;
          detached.set(child, stat.start);
          collect(child);
        }
      }
    } catch { /* a process exited, or the platform has no procfs */ }
  }
  function send(how: NodeJS.Signals) {
    group(how);
    for (const [child, start] of detached) {
      const stat = statOf(child);
      if (!stat || stat.start !== start || stat.dead) detached.delete(child);
      else try { process.kill(child, how); } catch { /* gone */ }
    }
  }
  return {
    terminate() {
      if (pid && pid > 1) collect(pid);
      send('SIGTERM');
    },
    kill() { send('SIGKILL'); },
    async settle() {
      for (let i = 0; i < 10 && (group(0) || detached.size); i++) {
        send('SIGKILL');
        await pause(15);
      }
    },
  };
}
