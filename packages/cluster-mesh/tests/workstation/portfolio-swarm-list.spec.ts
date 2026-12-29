import { expect, it } from 'vitest';
import { isUlid } from '../../src/workstation/portfolio/record.js';
import { displayTitle, folderOf, homeEntries, isLane, parseLayout, parseSwarmList, projectOf, seatOf } from '../../src/workstation/portfolio/swarm-list.js';
import { createUlid } from '../../src/workstation/portfolio/ulid.js';

const home = '/absent-home';

it('reads titles, folders and seats as h2a does', () => {
  expect(displayTitle('P1 · Maps')).toBe('Maps');
  expect(displayTitle('Maps')).toBe('Maps');
  expect(folderOf('atlas', home)).toBe('/absent-home/src/atlas');
  expect(folderOf('~/notes', home)).toBe('/absent-home/notes');
  expect(folderOf('/work/atlas/', home)).toBe('/work/atlas');
  expect(projectOf('/absent-home/src/a/b', home)).toBe('a/b');
  expect(projectOf('/work/atlas', home)).toBe('/work/atlas');
  expect(seatOf({ project: 'a', convId: 'talk', hrole: 'CONTROL' })).toEqual({ role: 'CONTROL', conversationId: 'talk' });
  for (const entry of [{ convId: 'talk', pinned: true }, { hrole: 'CONTROL' }, { convId: 'talk', hrole: 'boss', pinned: true }]) {
    expect(seatOf({ project: 'a', ...entry })).toBeNull();
  }
  expect(isLane('/w/a/.lanes/x', ['/w/a'])).toBe(true);
  expect(isLane('/w/a/tmp/x', ['/w/a'])).toBe(true);
  expect(isLane('/w/a/inner', ['/w/a'])).toBe(false);
  expect(isLane('/w/ab', ['/w/a'])).toBe(false);
});

it('chooses the active entry of a repository listed twice', () => {
  const entries = [{ project: 'atlas', status: 'inactive' }, { project: 'atlas', status: 'active' }, { project: 'atlas', status: 'active', n: 3 }];
  const list = parseSwarmList(JSON.stringify({ portfolios: [{ title: 'Maps', workspaces: entries }] }))!;
  expect(homeEntries(list, home).get('/absent-home/src/atlas')).toBe(list.portfolios[0]!.workspaces[1]);
});

it('refuses other files, and makes valid identifiers', () => {
  for (const raw of ['', '[]', '{"portfolios":[{"title":"Maps"}]}', '{"portfolios":[{"title":"Maps","workspaces":[{}]}]}']) {
    expect(parseSwarmList(raw)).toBeNull();
    expect(parseLayout(raw)).toBeNull();
  }
  expect(parseLayout('{"kind":"h2a.layout.portfolios","groups":[{"title":"Maps","projects":["atlas"]}]}')).toHaveLength(1);
  const ids = [createUlid(0), createUlid(), createUlid()];
  expect(ids.every(isUlid)).toBe(true);
  expect(new Set(ids).size).toBe(3);
  expect(ids[0]!.startsWith('0000000000')).toBe(true);
});
