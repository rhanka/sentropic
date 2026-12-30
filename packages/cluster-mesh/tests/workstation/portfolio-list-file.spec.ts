import { chmodSync, linkSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { importPortfolios } from '../../src/workstation/portfolio/import.js';
import { writeSwarmList } from '../../src/workstation/portfolio/list-file.js';
import { temporaryFolder } from './conversation/fixtures.js';

const list = { note: 'mine', portfolios: [{ id: 'P0', title: 'Maps', workspaces: [{ project: 'atlas', status: 'active' }] }] };
const raw = `${JSON.stringify(list, null, 2)}\n`;

async function setup() {
  const home = realpathSync(temporaryFolder());
  const path = join(home, 'list.json');
  writeFileSync(path, raw);
  chmodSync(path, 0o640);
  const { record } = await importPortfolios(list, [], null, home);
  const renamed = (name: string) => ({ ...record, portfolios: record.portfolios.map(item => ({ ...item, name })) });
  return { home, path, record, renamed };
}

it('writes by rename and keeps one copy of the first content', async () => {
  const { home, path, record, renamed } = await setup();
  expect(writeSwarmList(path, record, home).changed).toBe(false);
  expect(readdirSync(home)).toEqual(['list.json']);
  expect(writeSwarmList(path, renamed('Charts'), home).changed).toBe(true);
  expect(readFileSync(path, 'utf8')).toBe(raw.replace('Maps', 'Charts'));
  expect(statSync(path).mode & 0o777).toBe(0o640);
  writeSwarmList(path, renamed('Plans'), home);
  expect(readdirSync(home).sort()).toEqual(['list.json', 'list.json.before-cluster-mesh']);
  expect(readFileSync(`${path}.before-cluster-mesh`, 'utf8')).toBe(raw);
});

it('refuses a link, a missing file and another file', async () => {
  const { home, path, renamed } = await setup();
  const other = join(home, 'other.json');
  symlinkSync(path, other);
  expect(() => writeSwarmList(other, renamed('Charts'), home)).toThrow('or a link');
  rmSync(other);
  expect(() => writeSwarmList(other, renamed('Charts'), home)).toThrow('or a link');
  linkSync(path, other);
  expect(() => writeSwarmList(path, renamed('Charts'), home)).toThrow('or a link');
  rmSync(other);
  writeFileSync(other, '{}');
  expect(() => writeSwarmList(other, renamed('Charts'), home)).toThrow('Not a list');
  expect(readFileSync(path, 'utf8')).toBe(raw);
});
