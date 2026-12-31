import { parentPort, workerData } from 'node:worker_threads';
import { conductorBindings, conductorViews } from '../local/h2a/runtime/governance/conductor.js';
import type { SeatReading, SeatRow } from './seats.js';

export function readSeats(root: string, rows: readonly SeatRow[]): Map<string, SeatReading> {
  const bind = conductorBindings();
  const repositories = new Map<string, Parameters<typeof conductorViews>[1][number]>();
  const bound = rows.flatMap(row => {
    const folder = bind(row.folder);
    if (!folder || folder.isLinkedWorktree) return [];
    const listed = row.repoFolder === undefined ? folder : bind(row.repoFolder);
    const repository = folder.gitCommonDir;
    if (!listed || listed.isLinkedWorktree || listed.gitCommonDir !== repository) return [];
    repositories.set(repository, { workspaceId: folder.repoWorkspaceId, workspacePath: folder.repoMainRoot });
    return [{ row, repository }];
  });
  const paths = [...repositories.keys()];
  const views = conductorViews(root, [...repositories.values()], bind);
  const terminals = new Map(paths.map((path, index) => {
    const view = views[index];
    return [path, view?.conductor && !view.reason ? view.terminal : undefined];
  }));
  return new Map(bound.map(({ row, repository }) => [row.sid, { repository, conducts: terminals.get(repository) === row.nativeId }]));
}

if (parentPort) {
  const { root, rows } = workerData as { root: string; rows: SeatRow[] };
  parentPort.postMessage(readSeats(root, rows));
}
