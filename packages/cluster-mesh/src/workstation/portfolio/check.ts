/** Compares the record with the portfolios of h2a, and with the folders and the open conversations of the workstation. */
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gitIdOf } from './import.js';
import type { PortfolioRecord, PortfolioWorkspace } from './record.js';
import { displayTitle, folderOf, isLane, projectOf, type LayoutGroup } from './swarm-list.js';

export interface CheckResult {
  /** Any difference makes the command end with an error. */
  readonly differences: readonly string[];
  readonly notes: readonly string[];
}

const MAX_NEIGHBOURS = 200;

/** A renamed folder is looked for beside the former one only, by its git identity. */
async function renamedTo(item: PortfolioWorkspace, recorded: ReadonlySet<string>): Promise<string | undefined> {
  if (!item.gitId) return undefined;
  const parent = dirname(item.folder);
  let names: string[] = [];
  try { names = readdirSync(parent).slice(0, MAX_NEIGHBOURS); } catch { /* the parent is gone too */ }
  const found: string[] = [];
  for (const folder of names.map(name => join(parent, name))) {
    if (!recorded.has(folder) && await gitIdOf(folder) === item.gitId) found.push(folder);
  }
  return found.length === 1 ? found[0] : undefined;
}

/** `open` holds the conversations that run now; undefined when they are not known. */
export async function checkPortfolios(record: PortfolioRecord, layout: readonly LayoutGroup[], home: string,
  open?: ReadonlySet<string>): Promise<CheckResult> {
  const differences: string[] = [];
  const notes: string[] = [];
  const recorded = new Set(record.workspaces.map(item => item.folder));
  const portfolios = [...record.portfolios].sort((a, b) => a.order - b.order);
  const groups = new Map(layout.map(group => [displayTitle(group.title), group]));

  for (const { id, name } of portfolios) {
    const group = groups.get(name);
    if (!group) { differences.push(`Portfolio missing in h2a: ${name}`); continue; }
    const own = record.workspaces.filter(item => item.portfolioId === id);
    const theirs = new Set(group.projects.map(project => folderOf(project, home)).filter(folder => !isLane(folder, recorded)));
    for (const item of own) if (item.active && !theirs.has(item.folder)) differences.push(`Repository missing in h2a under ${name}: ${item.label}`);
    for (const folder of theirs) {
      if (!own.some(item => item.folder === folder)) differences.push(`Repository only in h2a under ${name}: ${projectOf(folder, home)}`);
    }
  }
  const names = new Set(portfolios.map(item => item.name));
  for (const [title, group] of groups) {
    if (!names.has(title)) (group.open === false ? notes : differences).push(`Portfolio only in h2a: ${title}`);
  }
  const ours = portfolios.map(item => item.name).filter(name => groups.has(name));
  const shown = [...groups.keys()].filter(title => names.has(title));
  if (ours.join('\n') !== shown.join('\n')) differences.push(`Order in h2a: ${shown.join(', ')}. Order in the record: ${ours.join(', ')}.`);

  for (const item of record.workspaces.filter(value => !existsSync(value.folder))) {
    const folder = await renamedTo(item, recorded);
    (item.active ? differences : notes).push(`Folder not found for ${item.label}: ${item.folder}` +
      (folder ? `. Run: portfolio folder ${item.id} ${JSON.stringify(folder)}` : ''));
  }
  if (!open) notes.push('The open conversations are unknown here: the roles were not compared with them.');
  for (const item of open ? record.workspaces : []) {
    for (const seat of item.seats) {
      if (item.active && !open?.has(seat.conversationId)) notes.push(`No open conversation for ${seat.role} of ${item.label}`);
      if (!item.active && open?.has(seat.conversationId)) notes.push(`Inactive repository with an open conversation: ${item.label}`);
    }
  }
  return { differences, notes };
}
