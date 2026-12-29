/** Changes of portfolios: each function gives the next record, or refuses with a message. */
import { isDisplayName, isUlid, type Portfolio, type PortfolioRecord } from './record.js';
import { PortfolioError } from './store.js';
import { createUlid } from './ulid.js';

export const sorted = <T extends { readonly order: number }>(items: readonly T[]): T[] => [...items].sort((a, b) => a.order - b.order);
export const nextOrder = (items: readonly { readonly order: number }[]): number => Math.max(-1, ...items.map(item => item.order)) + 1;

/** Puts `item` at a position counted from 1, and numbers the others again. */
export function placeAt<T extends { readonly order: number }>(others: readonly T[], item: T, position: number): T[] {
  if (!Number.isInteger(position) || position < 1 || position > others.length + 1) {
    throw new PortfolioError(`The position is a number from 1 to ${others.length + 1}.`);
  }
  const items = sorted(others);
  items.splice(position - 1, 0, item);
  return items.map((value, order) => ({ ...value, order }));
}

/** One line of 1 to 64 bytes, for a portfolio or a repository. */
export function checkName(name: string): string {
  if (!isDisplayName(name)) throw new PortfolioError('A name is one line of 1 to 64 bytes, without hidden signs.');
  if (isUlid(name)) throw new PortfolioError('A name cannot have the form of an identifier.');
  return name;
}

export function findPortfolio(record: PortfolioRecord, ref: string): Portfolio {
  const found = record.portfolios.find(item => item.id === ref) ?? record.portfolios.find(item => item.name === ref);
  if (!found) throw new PortfolioError(`No portfolio has this name or identifier: ${ref}`);
  return found;
}

function freeName(record: PortfolioRecord, name: string): string {
  checkName(name);
  if (record.portfolios.some(item => item.name === name)) throw new PortfolioError(`This portfolio exists: ${name}`);
  return name;
}

export function createPortfolio(record: PortfolioRecord, name: string): PortfolioRecord {
  const created = { id: createUlid(), name: freeName(record, name), order: nextOrder(record.portfolios) };
  return { ...record, portfolios: [...record.portfolios, created] };
}

export function renamePortfolio(record: PortfolioRecord, ref: string, name: string): PortfolioRecord {
  const { id } = findPortfolio(record, ref);
  freeName(record, name);
  return { ...record, portfolios: record.portfolios.map(item => item.id === id ? { ...item, name } : item) };
}

/** h2a holds the first portfolio as permanent: it stays the first. */
function notFirst(record: PortfolioRecord, portfolio: Portfolio): void {
  if (record.portfolios.length > 1 && sorted(record.portfolios)[0]!.id === portfolio.id) {
    throw new PortfolioError(`The first portfolio is permanent in h2a and stays the first: ${portfolio.name}`);
  }
}

export function orderPortfolio(record: PortfolioRecord, ref: string, position: number): PortfolioRecord {
  const portfolio = findPortfolio(record, ref);
  notFirst(record, portfolio);
  if (position === 1) notFirst(record, sorted(record.portfolios)[0]!);
  return { ...record, portfolios: placeAt(record.portfolios.filter(item => item.id !== portfolio.id), portfolio, position) };
}

export function removePortfolio(record: PortfolioRecord, ref: string): PortfolioRecord {
  const portfolio = findPortfolio(record, ref);
  notFirst(record, portfolio);
  const count = record.workspaces.filter(item => item.portfolioId === portfolio.id).length;
  if (count > 0) throw new PortfolioError(`Move its repositories first (${count}): ${portfolio.name}`);
  return { ...record, portfolios: record.portfolios.filter(item => item.id !== portfolio.id) };
}
