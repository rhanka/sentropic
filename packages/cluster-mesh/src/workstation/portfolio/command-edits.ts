/** The commands that change the record, each with the number of words that it accepts. */
import { statSync } from 'node:fs';
import { createPortfolio, orderPortfolio, removePortfolio, renamePortfolio } from './edit.js';
import { activateWorkspace, addWorkspace, changeFolder, labelWorkspace, moveWorkspace, setRole, type FolderIdentity } from './edit-workspaces.js';
import { gitIdOf } from './import.js';
import type { PortfolioRecord } from './record.js';
import { PortfolioError } from './store.js';
import { resolvedFolder } from './swarm-list.js';

/** Words that the command does not understand, as opposed to a change that it refuses. */
export class PortfolioUsageError extends PortfolioError {}

function positionOf(word: string): number {
  if (!/^\d+$/.test(word)) throw new PortfolioUsageError(`Not a position, use a whole number: ${word}`);
  return Number(word);
}

type Edit = (record: PortfolioRecord, args: readonly string[]) => PortfolioRecord | Promise<PortfolioRecord>;

async function identityOf(path: string): Promise<FolderIdentity> {
  const folder = resolvedFolder(path);
  if (!statSync(folder, { throwIfNoEntry: false })?.isDirectory()) throw new PortfolioError(`Folder not found: ${folder}`);
  const gitId = await gitIdOf(folder);
  return { folder, ...(gitId ? { gitId } : {}) };
}

export const EDITS: Readonly<Record<string, readonly [least: number, most: number, edit: Edit]>> = {
  create: [1, 1, (record, [name]) => createPortfolio(record, name!)],
  rename: [2, 2, (record, [ref, name]) => renamePortfolio(record, ref!, name!)],
  order: [2, 2, (record, [ref, position]) => orderPortfolio(record, ref!, positionOf(position!))],
  remove: [1, 1, (record, [ref]) => removePortfolio(record, ref!)],
  add: [2, 2, async (record, [folder, ref]) => addWorkspace(record, await identityOf(folder!), ref!)],
  move: [2, 3, (record, [ref, to, position]) => moveWorkspace(record, ref!, to!, position === undefined ? undefined : positionOf(position))],
  label: [2, 2, (record, [ref, name]) => labelWorkspace(record, ref!, name!)],
  active: [2, 2, (record, [ref, state]) => {
    if (state !== 'on' && state !== 'off') throw new PortfolioError('Use on or off.');
    return activateWorkspace(record, ref!, state === 'on');
  }],
  folder: [2, 2, async (record, [ref, folder]) => changeFolder(record, ref!, await identityOf(folder!))],
  role: [3, 3, (record, [ref, role, conversation]) => setRole(record, ref!, role!, conversation!)],
};
