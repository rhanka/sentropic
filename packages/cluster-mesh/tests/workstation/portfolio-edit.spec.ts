import { expect, it } from 'vitest';
import { createPortfolio, orderPortfolio, removePortfolio, renamePortfolio, sorted } from '../../src/workstation/portfolio/edit.js';
import { checkPortfolioRecord, EMPTY_PORTFOLIO_RECORD, type PortfolioRecord } from '../../src/workstation/portfolio/record.js';

const record = ['Base', 'Maps', 'Games', 'Notes'].reduce(createPortfolio, EMPTY_PORTFOLIO_RECORD);
const names = (value: PortfolioRecord) => sorted(value.portfolios).map(item => item.name);

it('creates, renames, orders and removes portfolios', () => {
  expect(checkPortfolioRecord(record)).toEqual(record);
  expect(names(record)).toEqual(['Base', 'Maps', 'Games', 'Notes']);
  expect(names(renamePortfolio(record, record.portfolios[1]!.id, 'Charts'))).toEqual(['Base', 'Charts', 'Games', 'Notes']);
  expect(names(orderPortfolio(record, 'Notes', 2))).toEqual(['Base', 'Notes', 'Maps', 'Games']);
  expect(names(orderPortfolio(record, 'Maps', 4))).toEqual(['Base', 'Games', 'Notes', 'Maps']);
  expect(names(removePortfolio(record, 'Maps'))).toEqual(['Base', 'Games', 'Notes']);
});

it('finds an identifier before a name, and refuses a name in that form', () => {
  const [base, maps] = record.portfolios;
  const twin = { ...record, portfolios: [{ ...base!, name: maps!.id }, ...record.portfolios.slice(1)] };
  expect(checkPortfolioRecord(twin)).toEqual(twin);
  expect(names(renamePortfolio(twin, maps!.id, 'Charts'))).toEqual([maps!.id, 'Charts', 'Games', 'Notes']);
  expect(() => createPortfolio(record, maps!.id)).toThrow('form of an identifier');
  expect(() => renamePortfolio(record, 'Maps', base!.id)).toThrow('form of an identifier');
});

it('refuses a bad name, a bad position, the first portfolio and one that is not empty', () => {
  const { id: portfolioId } = record.portfolios[1]!;
  const full = { ...record, workspaces: [{ id: '01ARZ3NDEKTSV4RRFFQ69G5FAV', portfolioId, label: 'atlas', order: 0, active: true, folder: '/w', seats: [] }] };
  for (const [action, message] of [
    [() => createPortfolio(record, 'Maps'), 'exists'], [() => createPortfolio(record, 'a\nb'), 'one line'],
    [() => renamePortfolio(record, 'None', 'New'), 'No portfolio'], [() => renamePortfolio(record, 'Maps', 'Games'), 'exists'],
    [() => orderPortfolio(record, 'Maps', 5), 'from 1 to 4'], [() => orderPortfolio(record, 'Maps', 1), 'permanent'],
    [() => orderPortfolio(record, 'Base', 2), 'permanent'], [() => removePortfolio(record, 'Base'), 'permanent'],
    [() => removePortfolio(full, 'Maps'), 'Move its repositories first (1)'],
  ] as const) expect(action).toThrow(message);
});
