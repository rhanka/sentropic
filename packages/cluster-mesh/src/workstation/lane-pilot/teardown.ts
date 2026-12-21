import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { LaneState } from './types.js';

const PROJECT_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function writeFileAtomic(target: string, content: string, mode = 0o600): void {
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, content, { mode });
  renameSync(tmp, target);
}

export function writeJsonAtomic(target: string, data: unknown, mode = 0o600): void {
  writeFileAtomic(target, `${JSON.stringify(data, null, 2)}\n`, mode);
}

export function writeDoneAtomic(target: string, state: LaneState): void {
  writeFileAtomic(target, `${state}\n`, 0o644);
}

export interface ComposeTeardownResult {
  readonly project: string;
  readonly ok: boolean;
  readonly error?: string;
}

export type CommandRunner = (file: string, args: readonly string[]) => { readonly status: number | null; readonly error?: string };

const defaultRunner: CommandRunner = (file, args) => {
  const res = spawnSync(file, [...args], { encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'ignore', 'pipe'] });
  return { status: res.status, ...(res.error ? { error: res.error.message } : {}) };
};

/** Teardown compose stacks and volumes owned by a lane run. */
export function teardownComposeProjects(
  projects: readonly string[],
  run: CommandRunner = defaultRunner,
): readonly ComposeTeardownResult[] {
  const results: ComposeTeardownResult[] = [];
  for (const project of new Set(projects)) {
    if (!PROJECT_RE.test(project)) {
      results.push({ project, ok: false, error: 'invalid compose project name' });
      continue;
    }
    const res = run('docker', ['compose', '-p', project, 'down', '-v']);
    if (res.error || res.status !== 0) {
      results.push({ project, ok: false, error: res.error ?? `exit ${res.status}` });
    } else {
      results.push({ project, ok: true });
    }
  }
  return results;
}

/** Check whether a cgroup directory's memory.events recorded an OOM kill. */
export function detectOomKillFromMemoryEvents(content: string): boolean {
  const m = /^oom_kill\s+(\d+)$/m.exec(content);
  return m ? Number(m[1]) > 0 : false;
}

export function removeDirSafe(path: string, rm: (p: string) => void): void {
  if (existsSync(path)) {
    try { rm(path); } catch { /* best-effort cleanup */ }
  }
}
