import { parentPort, workerData } from 'node:worker_threads';
import { conductorSnapshot, type CatalogueSeatProof } from '../local/h2a/runtime/governance/conductor.js';
import { findEnclosingGitRoot, safeRealpath, type LocalRepoBinding } from '../local/h2a/runtime/onboarding-core.js';
import { seatBindings } from './seats-git.js';
import type { SeatBatch, SeatReading, SeatRow } from './seats.js';

export type SeatWorkerReply = SeatBatch | 'done' | 'failed';

const unavailable = { unread: true, conducts: false };
const invalidSeat = (reason?: string) =>
  reason === 'claim-journal-reconciliation-required' || reason === 'claim-clone-ambiguous' ||
  reason === 'operator-grant-invalid';
const unresolvedHolder = (reason?: string) =>
  reason === 'operator-grant-binding-mismatch' || reason === 'claim-dormant' ||
  reason === 'attachment-provider-unverified' || reason === 'multiple-claims-reconciliation-required';

export function seatBatchReader(root: string, bind = seatBindings()) {
  const previous = new Map<string, CatalogueSeatProof>();
  return async (rows: readonly SeatRow[], receive: (batch: SeatBatch) => void = () => {}) => {
    const snapshot = conductorSnapshot(root);
    const signal = AbortSignal.timeout(25_000);
    const folders = new Map<string, Promise<LocalRepoBinding | undefined>>();
    const resolve = (path: string) => {
      if (!folders.has(path)) folders.set(path, bind(path, signal).catch(() => undefined));
      return folders.get(path)!;
    };
    const repositories = new Map<string, ReturnType<typeof elect>>();
    async function elect(folder: LocalRepoBinding) {
      const main = await resolve(folder.repoMainRoot);
      const { view, proof } = snapshot.view({ workspaceId: folder.repoWorkspaceId, workspacePath: folder.repoMainRoot },
        path => safeRealpath(path) === folder.repoMainRoot ? main : undefined, previous.get(folder.gitCommonDir));
      if (proof) previous.set(folder.gitCommonDir, proof);
      else if (view.live) previous.delete(folder.gitCommonDir);
      return { view, proof };
    }
    const readRow = async (row: SeatRow): Promise<[string, SeatReading]> => {
      const [folder, listed] = await Promise.all([resolve(row.folder), resolve(row.repoFolder ?? row.folder)]);
      let reading: SeatReading = unavailable;
      if (folder && listed && !folder.isLinkedWorktree && !listed.isLinkedWorktree && listed.gitCommonDir === folder.gitCommonDir) {
        const repository = folder.gitCommonDir;
        if (!repositories.has(repository)) repositories.set(repository, elect(folder));
        const { view, proof } = await repositories.get(repository)!;
        reading = {
          repository,
          conducts: !!proof && proof.terminal === row.nativeId,
          live: view.live,
          unread: invalidSeat(view.reason) || unresolvedHolder(view.reason),
          noFreshPresence: !view.live && !invalidSeat(view.reason),
          ...(proof ? { tool: proof.tool } : {}),
        };
      }
      return [row.sid, reading];
    };
    const groups = new Map<string, SeatRow[]>();
    for (const row of rows) {
      const path = row.repoFolder ?? row.folder;
      const real = safeRealpath(path);
      const group = (real && findEnclosingGitRoot(real)) ?? path;
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group)!.push(row);
    }
    const batches = await Promise.all([...groups.values()].map(async group => {
      const entries = await Promise.all(group.map(readRow));
      receive(new Map(entries));
      return entries;
    }));
    const result = new Map(batches.flat());
    for (const repository of previous.keys()) if (!repositories.has(repository)) previous.delete(repository);
    return result;
  };
}

export const readSeats = (root: string, rows: readonly SeatRow[]) => seatBatchReader(root)(rows);

if (parentPort) {
  const port = parentPort;
  const read = seatBatchReader(workerData.root);
  port.on('message', async (rows: SeatRow[]) => {
    try {
      await read(rows, batch => port.postMessage(batch));
      port.postMessage('done');
    } catch {
      port.postMessage('failed');
    }
  });
}
