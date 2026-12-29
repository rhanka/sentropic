import { mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { EDITS } from '../../src/workstation/portfolio/command-edits.js';
import { checkPortfolioRecord, EMPTY_PORTFOLIO_RECORD, type PortfolioRecord } from '../../src/workstation/portfolio/record.js';
import { temporaryFolder } from './conversation/fixtures.js';

it('changes the record with the words of each command', async () => {
  const work = realpathSync(temporaryFolder());
  for (const name of ['atlas', 'world']) mkdirSync(join(work, name));
  let record: PortfolioRecord = EMPTY_PORTFOLIO_RECORD;
  for (const [command, ...args] of [['create', 'Base'], ['create', 'Maps'], ['create', 'Old'], ['rename', 'Old', 'Games'], ['order', 'Games', '2'],
    ['add', join(work, 'atlas'), 'Maps'], ['move', 'atlas', 'Games', '1'], ['label', 'atlas', 'World map'], ['active', 'World map', 'off'],
    ['folder', 'World map', join(work, 'world')], ['role', 'World map', 'control', 'talk-1'], ['remove', 'Maps']] as const) {
    const [least, most, edit] = EDITS[command]!;
    expect(args.length >= least && args.length <= most).toBe(true);
    record = await edit(record, args);
  }
  expect(checkPortfolioRecord(record)).toEqual(record);
  expect(record.portfolios.map(({ name, order }) => [name, order])).toEqual([['Base', 0], ['Games', 1]]);
  expect(record.workspaces).toEqual([{ id: expect.any(String), portfolioId: record.portfolios[1]!.id, label: 'World map', order: 0, active: false,
    folder: join(work, 'world'), seats: [{ role: 'CONTROL', conversationId: 'talk-1' }] }]);
  await expect(EDITS.add![2](record, [join(work, 'none'), 'Games'])).rejects.toThrow('Folder not found');
  expect(() => EDITS.active![2](record, ['World map', 'maybe'])).toThrow('on or off');
  expect(() => EDITS.order![2](record, ['Games', '3'])).toThrow('from 1 to 2');
});
