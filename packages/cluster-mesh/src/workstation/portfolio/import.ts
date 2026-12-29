/** First filling of the record, from the list of swarm and the layout of h2a. It can be repeated: identifiers are kept. */
import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { durableWorkspaceIdAsync } from '../local/h2a/runtime/identity/workspace-id.js';
import { EMPTY_PORTFOLIO_RECORD, isDisplayName, isUlid, type Portfolio, type PortfolioRecord, type PortfolioWorkspace } from './record.js';
import { displayTitle, folderOf, homeEntries, isLane, seatOf, type LayoutGroup, type SwarmList } from './swarm-list.js';
import { createUlid } from './ulid.js';

export interface ImportResult {
  readonly record: PortfolioRecord;
  /** What was left out, for the person at the terminal. */
  readonly notes: readonly string[];
}

/** Only the top folder of a repository has a git identity: a folder inside it would claim the same one. */
export async function gitIdOf(folder: string): Promise<string | undefined> {
  return existsSync(join(folder, '.git')) ? durableWorkspaceIdAsync(folder).catch(() => undefined) : undefined;
}

/** Same portfolios, repositories and roles, whatever their place in the file. */
export function sameContent(a: PortfolioRecord, b: PortfolioRecord): boolean {
  const byId = <T extends { readonly id: string }>(items: readonly T[]) => new Map(items.map(item => [item.id, item]));
  return isDeepStrictEqual([byId(a.portfolios), byId(a.workspaces)], [byId(b.portfolios), byId(b.workspaces)]);
}

export async function importPortfolios(list: SwarmList, layout: readonly LayoutGroup[],
  current: PortfolioRecord | null, home: string): Promise<ImportResult> {
  const before = current ?? EMPTY_PORTFOLIO_RECORD;
  const notes: string[] = [];
  const portfolios: Portfolio[] = [];
  const workspaces: PortfolioWorkspace[] = [];
  const homes = homeEntries(list, home);
  const codes = list.portfolios.map(item => /^P(\d{1,3})$/.exec(String(item.id))?.[1]);
  const coded = codes.every(code => code !== undefined) && new Set(codes.map(Number)).size === codes.length;

  for (const [index, item] of list.portfolios.entries()) {
    const name = displayTitle(item.title);
    if (!isDisplayName(name) || portfolios.some(known => known.name === name)) {
      notes.push(`Portfolio skipped, its title is not valid or is used twice: ${JSON.stringify(name)}`);
      continue;
    }
    const ulid = layout.find(known => isUlid(known.id) && displayTitle(known.title) === name)?.id;
    const id = isUlid(ulid) ? ulid : before.portfolios.find(known => known.name === name)?.id ?? createUlid();
    portfolios.push({ id, name, order: coded ? Number(codes[index]) : index });

    for (const [order, entry] of item.workspaces.entries()) {
      const folder = folderOf(entry.project, home);
      if (homes.get(folder) !== entry) {
        notes.push(`Listed twice, the other entry is kept: ${entry.project} (in ${name})`);
        continue;
      }
      if (isLane(folder, homes.keys())) {
        notes.push(`Lane or worktree skipped, its repository covers it: ${entry.project}`);
        continue;
      }
      const known = before.workspaces.find(old => old.folder === folder) ??
        before.workspaces.find(old => old.label === basename(folder) && !homes.has(old.folder));
      const label = known?.label ?? basename(folder);
      if (!isDisplayName(label)) {
        notes.push(`Repository skipped, its name is not valid: ${entry.project}`);
        continue;
      }
      if (!existsSync(folder)) notes.push(`Folder not found: ${folder}`);
      const seat = seatOf(entry);
      if (!seat && (entry.convId || entry.hrole)) {
        notes.push(`No seat made, a role needs ${entry.convId ? 'one of the known words' : 'a conversation'}: ${entry.project}`);
      }
      const gitId = await gitIdOf(folder) ?? known?.gitId;
      workspaces.push({ id: known?.id ?? createUlid(), portfolioId: id, label, order, active: entry.status === 'active',
        folder, ...(gitId ? { gitId } : {}), seats: seat ? [seat] : [] });
    }
  }
  return { record: { ...before, portfolios, workspaces }, notes };
}
