/** Changes of repositories and of roles. A repository leaves the record only by being made inactive. */
import { basename } from 'node:path';
import { checkName, findPortfolio, nextOrder, placeAt } from './edit.js';
import { isConversationId, isFolder, isRole, type PortfolioRecord, type PortfolioWorkspace } from './record.js';
import { PortfolioError } from './store.js';
import { isLane } from './swarm-list.js';
import { createUlid } from './ulid.js';

export interface FolderIdentity { readonly folder: string; readonly gitId?: string }

export function findWorkspace(record: PortfolioRecord, ref: string): PortfolioWorkspace {
  const known = record.workspaces.find(item => item.id === ref);
  if (known) return known;
  const found = record.workspaces.filter(item => item.label === ref || item.folder === ref);
  if (found.length === 1) return found[0]!;
  throw new PortfolioError(found.length === 0 ? `No repository has this name, folder or identifier: ${ref}`
    : `Several repositories have this name, use an identifier: ${found.map(item => `${item.id} (${item.folder})`).join(', ')}`);
}

function change(record: PortfolioRecord, ref: string, more: (item: PortfolioWorkspace) => PortfolioWorkspace): PortfolioRecord {
  const { id } = findWorkspace(record, ref);
  return { ...record, workspaces: record.workspaces.map(item => item.id === id ? more(item) : item) };
}

function freeFolder(record: PortfolioRecord, folder: string): void {
  if (!isFolder(folder)) throw new PortfolioError(`Not an absolute folder: ${folder}`);
  if (record.workspaces.some(item => item.folder === folder)) throw new PortfolioError(`This folder is in the record: ${folder}`);
  if (isLane(folder, record.workspaces.map(item => item.folder))) {
    throw new PortfolioError(`A repository of the record covers this lane or worktree: ${folder}`);
  }
}

export function addWorkspace(record: PortfolioRecord, { folder, gitId }: FolderIdentity, portfolio: string): PortfolioRecord {
  const { id: portfolioId } = findPortfolio(record, portfolio);
  freeFolder(record, folder);
  const order = nextOrder(record.workspaces.filter(item => item.portfolioId === portfolioId));
  return { ...record, workspaces: [...record.workspaces, { id: createUlid(), portfolioId, label: checkName(basename(folder)), order,
    active: true, folder, ...(gitId ? { gitId } : {}), seats: [] }] };
}

export function moveWorkspace(record: PortfolioRecord, ref: string, portfolio: string, position?: number): PortfolioRecord {
  const item = findWorkspace(record, ref);
  const { id: portfolioId } = findPortfolio(record, portfolio);
  const others = record.workspaces.filter(value => value.portfolioId === portfolioId && value.id !== item.id);
  const placed = new Map(placeAt(others, { ...item, portfolioId }, position ?? others.length + 1).map(value => [value.id, value]));
  return { ...record, workspaces: record.workspaces.map(value => placed.get(value.id) ?? value) };
}

export const labelWorkspace = (record: PortfolioRecord, ref: string, label: string): PortfolioRecord =>
  change(record, ref, item => ({ ...item, label: checkName(label) }));

export const activateWorkspace = (record: PortfolioRecord, ref: string, active: boolean): PortfolioRecord =>
  change(record, ref, item => ({ ...item, active }));

export function changeFolder(record: PortfolioRecord, ref: string, { folder, gitId }: FolderIdentity): PortfolioRecord {
  const { id } = findWorkspace(record, ref);
  freeFolder({ ...record, workspaces: record.workspaces.filter(item => item.id !== id) }, folder);
  return change(record, id, ({ gitId: _former, ...item }) => ({ ...item, folder, ...(gitId ? { gitId } : {}) }));
}

/** `none` takes the role of the conversation back. One conversation has one role in a repository. */
export function setRole(record: PortfolioRecord, ref: string, word: string, conversationId: string): PortfolioRecord {
  const role = word.toUpperCase();
  if (!isRole(role) && role !== 'NONE') throw new PortfolioError(`Not a role: ${word}`);
  if (!isConversationId(conversationId)) throw new PortfolioError(`Not a conversation identifier: ${conversationId}`);
  return change(record, ref, item => {
    const others = item.seats.filter(seat => seat.conversationId !== conversationId);
    if (role === 'NONE' && others.length === item.seats.length) throw new PortfolioError(`This conversation has no role in ${item.label}.`);
    return { ...item, seats: isRole(role) ? [...others, { role, conversationId }] : others };
  });
}
