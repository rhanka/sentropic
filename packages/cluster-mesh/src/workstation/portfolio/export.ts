/** Writes what the record holds back into the list of swarm. Everything else in that list stays as it is. */
import { existsSync } from 'node:fs';
import { basename } from 'node:path';
import type { PortfolioRecord, PortfolioWorkspace } from './record.js';
import { displayTitle, folderOf, homeEntries, projectOf, seatOf, type ListPortfolio, type ListWorkspace, type SwarmList } from './swarm-list.js';

export interface ExportResult { readonly list: SwarmList; readonly notes: readonly string[] }

const byOrder = (a: { order: number }, b: { order: number }) => a.order - b.order;

/** Same title first, then the most repositories in common: a renamed portfolio keeps its other fields. */
function matchPortfolios(list: SwarmList, record: PortfolioRecord, known: ReadonlyMap<ListWorkspace, PortfolioWorkspace>) {
  const matches = new Map<string, ListPortfolio>();
  const free = new Set(list.portfolios);
  const take = (id: string, item: ListPortfolio | undefined) => { if (item && free.delete(item)) matches.set(id, item); };
  for (const { id, name } of record.portfolios) take(id, [...free].find(item => displayTitle(item.title) === name));
  const shared = record.portfolios.filter(({ id }) => !matches.has(id)).flatMap(({ id }) => [...free].map(item =>
    ({ id, item, count: item.workspaces.filter(entry => known.get(entry)?.portfolioId === id).length })));
  for (const { id, item, count } of shared.sort((a, b) => b.count - a.count)) if (count > 0 && !matches.has(id)) take(id, item);
  return { matches, free };
}

function writeEntry(old: ListWorkspace | undefined, item: PortfolioWorkspace, home: string): ListWorkspace {
  const entry: ListWorkspace = { ...old, project: old && folderOf(old.project, home) === item.folder ? old.project : projectOf(item.folder, home) };
  if (!old || (old.status === 'active') !== item.active) entry.status = item.active ? 'active' : 'inactive';
  // The list has room for one seat: the conductor, else the first.
  const seat = item.seats.find(value => value.role === 'CONDUCTOR') ?? item.seats[0];
  const before = old ? seatOf(old) : null;
  if (seat && (seat.role !== before?.role || seat.conversationId !== before?.conversationId)) {
    entry.hrole = seat.role;
    entry.convId = seat.conversationId;
  } else if (!seat && before) {
    delete entry.hrole;
    delete entry.convId;
  }
  return entry;
}

/** The codes P0, P1… give the order to h2a: they are made again only when the order changed. */
function writeCodes(portfolios: readonly ListPortfolio[], list: SwarmList): SwarmList {
  const code = (item: ListPortfolio) => Number(/^P(\d+)$/.exec(String(item.id))?.[1] ?? NaN);
  const first = Math.min(...list.portfolios.map(code));
  const kept = !Number.isFinite(first) || portfolios.every((item, i) => i === 0 ? code(item) >= 0 : code(item) > code(portfolios[i - 1]!));
  const ids = new Map<unknown, unknown>(portfolios.map((item, i) => [item.id, kept ? item.id : `P${first + i}`]));
  const removed = new Set<unknown>(list.portfolios.map(item => item.id).filter(id => !ids.has(id)));
  const follow = (id: unknown) => ids.has(id) ? ids.get(id) : id;
  const relations = Array.isArray(list.relations) ? { relations: list.relations
    .filter(item => !removed.has(item?.from) && !removed.has(item?.to))
    .map(item => ({ ...item, from: follow(item?.from), to: follow(item?.to) })) } : {};
  return { ...list, portfolios: portfolios.map(item => ids.get(item.id) === item.id ? item : { ...item, id: ids.get(item.id) }), ...relations };
}

export function exportPortfolios(list: SwarmList, record: PortfolioRecord, home: string): ExportResult {
  const notes: string[] = [];
  const homes = homeEntries(list, home);
  const known = new Map<ListWorkspace, PortfolioWorkspace>();
  const old = new Map<string, ListWorkspace>();
  const pair = (entry: ListWorkspace, item: PortfolioWorkspace) => { known.set(entry, item); old.set(item.id, entry); };
  for (const item of record.workspaces) { const entry = homes.get(item.folder); if (entry) pair(entry, item); }
  // A repository whose folder changed: its former entry has no folder any more, and the same name or conversation.
  for (const item of record.workspaces.filter(value => !old.has(value.id))) {
    const former = [...homes].filter(([folder, entry]) => !known.has(entry) && !existsSync(folder) && (basename(folder) === item.label ||
      item.seats.some(seat => seat.conversationId === entry.convId)));
    if (former.length === 1) pair(former[0]![1], item);
  }
  const { matches, free } = matchPortfolios(list, record, known);

  const portfolios = [...record.portfolios].sort(byOrder).map((portfolio): ListPortfolio => {
    const from = matches.get(portfolio.id);
    const workspaces = record.workspaces.filter(item => item.portfolioId === portfolio.id).sort(byOrder).map(item => {
      if (item.seats.length > 1) notes.push(`Only one role is written for ${item.label}, the list has no room for the others.`);
      return { source: old.get(item.id), entry: writeEntry(old.get(item.id), item, home) };
    });
    // An entry that the record does not hold stays after the entry that it followed.
    let after: ListWorkspace | undefined;
    for (const entry of from?.workspaces ?? []) {
      const item = known.get(entry);
      if (!item) workspaces.splice(after ? workspaces.findIndex(value => value.source === after) + 1 : 0, 0, { source: entry, entry });
      if (!item || item.portfolioId === portfolio.id) after = entry;
    }
    const title = from && displayTitle(from.title) === portfolio.name ? from.title : portfolio.name;
    return { ...from, ...(from ? {} : { id: portfolio.id, open: true }), title, workspaces: workspaces.map(item => item.entry) };
  });
  for (const item of free) {
    const rest = item.workspaces.filter(entry => !known.has(entry));
    if (rest.length > 0) portfolios.push({ ...item, workspaces: rest });
    notes.push(`${rest.length > 0 ? 'Not in the record, kept with what the record does not hold' : 'Removed from the list'}: ${displayTitle(item.title)}`);
  }
  return { list: writeCodes(portfolios, list), notes };
}
