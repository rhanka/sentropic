import { mkdirSync, readFileSync, readdirSync, rmdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const GROUPS = '/sys/fs/cgroup';
export interface OwnGroup {
  /** The same program, started inside the group. */
  enter(file: string, args: readonly string[]): readonly [string, ...string[]];
  /** Never 0 or 1: a signal to them reaches others. Processes that live in it, those that left their session and hid their origin too. */
  members(): number[];
  kill(): void;
  remove(): void;
}

/**
 * A control group for one command, under the one of stp. A process cannot leave it by itself, so nothing is lost when a
 * program becomes a service. Null where the group of stp does not belong to the owner, as in a plain login terminal.
 */
export function openGroup(id: string, root = GROUPS): OwnGroup | null {
  let path: string;
  try {
    const own = /^0::(\/.*)$/m.exec(readFileSync('/proc/self/cgroup', 'utf8'))![1]!;
    path = join(root, own, `stp-command-${id}`);
    mkdirSync(path);
  } catch { return null; }
  const groups = (): string[] => { try { return [path, ...readdirSync(path, { recursive: true, withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => join(entry.parentPath, entry.name))]; } catch { return []; } };
  return {
    enter: (file, args) => ['/bin/sh', '-c', 'echo $$ > "$0" && exec "$@"', join(path, 'cgroup.procs'), file, ...args],
    members: () => groups().flatMap((group) => { try { return readFileSync(join(group, 'cgroup.procs'), 'utf8').split('\n').map(Number).filter((pid) => pid > 1); } catch { return []; } }),
    kill() { try { writeFileSync(join(path, 'cgroup.kill'), '1'); } catch { /* gone, or an old kernel: the processes are signalled one by one */ } },
    remove() { for (const group of groups().reverse()) try { rmdirSync(group); } catch { /* a process is still there */ } },
  };
}
