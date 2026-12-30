import { expect, it } from 'vitest';
import { createPortfolio, sorted } from '../../src/workstation/portfolio/edit.js';
import { activateWorkspace, addWorkspace, changeFolder, findWorkspace, labelWorkspace, moveWorkspace, setRole } from '../../src/workstation/portfolio/edit-workspaces.js';
import { checkPortfolioRecord, EMPTY_PORTFOLIO_RECORD, type PortfolioRecord } from '../../src/workstation/portfolio/record.js';

const gitId = `ws:${'a'.repeat(64)}`;
const empty = ['Maps', 'Games'].reduce(createPortfolio, EMPTY_PORTFOLIO_RECORD);
const record = ['atlas', 'legend', 'scale'].reduce((value, name) => addWorkspace(value, { folder: `/work/${name}`, gitId }, 'Maps'), empty);
const labels = (value: PortfolioRecord, portfolio: number) =>
  sorted(value.workspaces.filter(item => item.portfolioId === value.portfolios[portfolio]!.id)).map(item => item.label);

it('adds, moves, renames and stops repositories', () => {
  expect(checkPortfolioRecord(record)).toEqual(record);
  expect(labels(record, 0)).toEqual(['atlas', 'legend', 'scale']);
  expect(labels(moveWorkspace(record, 'scale', 'Maps', 1), 0)).toEqual(['scale', 'atlas', 'legend']);
  const moved = moveWorkspace(record, '/work/atlas', 'Games');
  expect([labels(moved, 0), labels(moved, 1)]).toEqual([['legend', 'scale'], ['atlas']]);
  expect(labels(labelWorkspace(record, 'atlas', 'World'), 0)).toEqual(['World', 'legend', 'scale']);
  expect(findWorkspace(activateWorkspace(record, 'atlas', false), 'atlas').active).toBe(false);
  const changed = findWorkspace(changeFolder(record, 'atlas', { folder: '/work/world' }), 'atlas');
  expect(changed).toMatchObject({ folder: '/work/world', id: record.workspaces[0]!.id });
  expect(changed).not.toHaveProperty('gitId');
});

it('gives one role to a conversation, and takes it back', () => {
  const given = setRole(setRole(record, 'atlas', 'control', 'talk-1'), 'atlas', 'CONDUCTOR', 'talk-1');
  expect(findWorkspace(given, 'atlas').seats).toEqual([{ role: 'CONDUCTOR', conversationId: 'talk-1' }]);
  expect(checkPortfolioRecord(given)).toEqual(given);
  expect(findWorkspace(setRole(given, 'atlas', 'none', 'talk-1'), 'atlas').seats).toEqual([]);
});

it('finds an identifier before a label, and refuses a label in that form', () => {
  const [atlas, legend] = record.workspaces;
  const twin = { ...record, workspaces: [{ ...atlas!, label: legend!.id }, ...record.workspaces.slice(1)] };
  expect(findWorkspace(twin, legend!.id).folder).toBe('/work/legend');
  expect(() => labelWorkspace(record, 'atlas', legend!.id)).toThrow('form of an identifier');
  expect(() => addWorkspace(record, { folder: `/work/${legend!.id}` }, 'Maps')).toThrow('form of an identifier');
});

it('refuses what the record cannot hold', () => {
  const twins = labelWorkspace(record, 'legend', 'atlas');
  for (const [action, message] of [
    [() => addWorkspace(record, { folder: '/work/atlas' }, 'Games'), 'is in the record'], [() => addWorkspace(record, { folder: 'work' }, 'Games'), 'absolute'],
    [() => addWorkspace(record, { folder: '/work/atlas/.lanes/one' }, 'Games'), 'covers'], [() => addWorkspace(record, { folder: '/x' }, 'None'), 'No portfolio'],
    [() => findWorkspace(twins, 'atlas'), 'Several'], [() => moveWorkspace(record, 'other', 'Maps'), 'No repository'],
    [() => changeFolder(record, 'atlas', { folder: '/work/scale' }), 'is in the record'], [() => setRole(record, 'atlas', 'boss', 'talk-1'), 'Not a role'],
    [() => setRole(record, 'atlas', 'none', 'talk-1'), 'has no role'], [() => setRole(record, 'atlas', 'control', 'a b'), 'Not a conversation'],
  ] as const) expect(action).toThrow(message);
});
