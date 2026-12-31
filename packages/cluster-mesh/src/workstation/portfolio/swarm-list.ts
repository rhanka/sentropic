/** The two files that this record is filled from: the list kept by swarm, and the output of `h2a layout ls --json`. */
import { existsSync, realpathSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { isConversationId, isRole, type Seat } from './record.js';

type Fields = Record<string, unknown>;
export type ListWorkspace = Fields & { project: string };
export type ListPortfolio = Fields & { title: string; workspaces: ListWorkspace[] };
export type SwarmList = Fields & { portfolios: ListPortfolio[] };
export interface LayoutGroup {
  readonly id?: unknown;
  readonly title: string;
  readonly open?: unknown;
  readonly projects: readonly string[];
}

const isObject = (value: unknown): value is Fields => !!value && typeof value === 'object' && !Array.isArray(value);
const isListWorkspace = (value: unknown): value is ListWorkspace =>
  isObject(value) && typeof value.project === 'string' && value.project !== '';
const isListPortfolio = (value: unknown): value is ListPortfolio => isObject(value) && typeof value.title === 'string' &&
  Array.isArray(value.workspaces) && value.workspaces.every(isListWorkspace);
const isGroup = (value: unknown): value is LayoutGroup => isObject(value) && typeof value.title === 'string' &&
  Array.isArray(value.projects) && value.projects.every(item => typeof item === 'string');

function parse(raw: string): unknown {
  try { return JSON.parse(raw); } catch { return null; }
}

export function parseSwarmList(raw: string): SwarmList | null {
  const value = parse(raw);
  return isObject(value) && Array.isArray(value.portfolios) && value.portfolios.every(isListPortfolio) ? value as SwarmList : null;
}

export function parseLayout(raw: string): readonly LayoutGroup[] | null {
  const value = parse(raw);
  return isObject(value) && value.kind === 'h2a.layout.portfolios' && Array.isArray(value.groups) && value.groups.every(isGroup)
    ? value.groups : null;
}

/** The title as h2a shows it, without the code « P1 · ». */
export const displayTitle = (title: string): string => title.replace(/^P\d+\s*·\s*/u, '').trim() || title.trim();

export function resolvedFolder(folder: string): string {
  try { return realpathSync(folder); } catch { return resolve(folder); }
}

/** A project is absolute, under the home folder with `~/`, or relative to `~/src`, as in the h2a layout. */
export const folderOf = (project: string, home: string): string =>
  resolvedFolder(project.startsWith('~/') ? join(home, project.slice(2)) : resolve(home, 'src', project));

export function projectOf(folder: string, home: string): string {
  const base = resolvedFolder(join(home, 'src')) + sep;
  return folder.startsWith(base) ? folder.slice(base.length) : folder;
}

export const isInside = (folder: string, parent: string): boolean => folder.startsWith(`${parent}/`);

/** A lane or a worktree inside a listed repository: its parent covers it. */
export function isLane(folder: string, repositories: Iterable<string>): boolean {
  for (const parent of repositories) {
    if (isInside(folder, parent) && (/^(\.|tmp\/)/.test(folder.slice(parent.length + 1)) ||
        (existsSync(join(folder, '.git')) && statSync(join(folder, '.git')).isFile()))) return true;
  }
  return false;
}

/** Only a written role with a conversation makes a seat: a role is never guessed. */
export const seatOf = (entry: ListWorkspace): Seat | null =>
  isRole(entry.hrole) && isConversationId(entry.convId) ? { role: entry.hrole, conversationId: entry.convId } : null;

/** The home of each folder: its first active entry, else its first entry. */
export function homeEntries(list: SwarmList, home: string): Map<string, ListWorkspace> {
  const homes = new Map<string, ListWorkspace>();
  for (const entry of list.portfolios.flatMap(item => item.workspaces)) {
    const folder = folderOf(entry.project, home);
    const known = homes.get(folder);
    if (!known || (known.status !== 'active' && entry.status === 'active')) homes.set(folder, entry);
  }
  return homes;
}
