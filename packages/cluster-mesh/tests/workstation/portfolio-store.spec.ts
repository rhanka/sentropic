import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { EMPTY_PORTFOLIO_RECORD } from '../../src/workstation/portfolio/record.js';
import { portfolioRecordPath, readPortfolio, readPortfolioRecord, writePortfolioRecord } from '../../src/workstation/portfolio/store.js';

let configDir: string;
beforeEach(() => { configDir = mkdtempSync(join(tmpdir(), 'portfolio-store-')); });
afterEach(() => { rmSync(configDir, { recursive: true, force: true }); });
const next = { ...EMPTY_PORTFOLIO_RECORD, portfolios: [{ id: '01ARZ3NDEKTSV4RRFFQ69G5FAV', name: 'Maps', order: 0 }] };

it('writes a private file, adds one to the revision and refuses an old revision', () => {
  expect(readPortfolio({ configDir })).toEqual({ state: 'absent', record: null });
  const first = writePortfolioRecord(next, { configDir });
  expect(first.revision).toBe(1);
  expect(readPortfolioRecord({ configDir })).toEqual(first);
  const path = portfolioRecordPath({ configDir });
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
  expect(() => writePortfolioRecord(next, { configDir })).toThrow('Another command changed the record');
  expect(writePortfolioRecord(first, { configDir }).revision).toBe(2);
  expect(readdirSync(dirname(path)).filter(name => name.startsWith('.tmp-'))).toEqual([]);
});

it('never throws on a bad file and never overwrites it', () => {
  const path = portfolioRecordPath({ configDir });
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '{"version":2}');
  expect(readPortfolio({ configDir })).toEqual({ state: 'unreadable', record: null });
  expect(() => writePortfolioRecord(next, { configDir })).toThrow('unreadable');
  expect(readFileSync(path, 'utf8')).toBe('{"version":2}');
  rmSync(path);
  symlinkSync(join(configDir, 'elsewhere.json'), path);
  expect(readPortfolioRecord({ configDir })).toBeNull();
  rmSync(path);
  mkdirSync(path);
  expect(readPortfolioRecord({ configDir })).toBeNull();
  expect(() => writePortfolioRecord({ ...next, revision: -5 }, { configDir })).toThrow('not valid');
});
