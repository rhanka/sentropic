// SPDX-License-Identifier: Apache-2.0
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const WATCHED = ['plan.md', 'PLAN.md', 'BRANCH.md', 'HANDOVER.md', 'AGENTS.md', '.track/head.json'] as const;
const text = (path: string): string => { try { return readFileSync(path, 'utf8'); } catch { return ''; } };

/** Branch, last commit and plan of a whole clone, without git and without a model. Two equal values: nothing to look at. */
export function stateOf(folder: string): string {
  const git = join(folder, '.git'), head = text(join(git, 'HEAD')).trim(), ref = /^ref: (refs\/[^\0]+)$/.exec(head)?.[1];
  const commit = ref && (text(join(git, ref)).trim() || text(join(git, 'packed-refs')).split('\n').find((line) => line.endsWith(` ${ref}`)));
  return JSON.stringify([head, commit, ...WATCHED.map((name) => {
    const stat = statSync(join(folder, name), { throwIfNoEntry: false });
    return stat ? [stat.size, stat.ctimeMs] : null;
  })]);
}
