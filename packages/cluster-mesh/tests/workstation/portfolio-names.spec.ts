import { expect, it, vi } from 'vitest';
import { createPortfolio } from '../../src/workstation/portfolio/edit.js';
import { addWorkspace, setRole } from '../../src/workstation/portfolio/edit-workspaces.js';
import { allowNames } from '../../src/workstation/portfolio/names.js';
import { EMPTY_PORTFOLIO_RECORD } from '../../src/workstation/portfolio/record.js';

const record = setRole(addWorkspace(createPortfolio(EMPTY_PORTFOLIO_RECORD, 'Maps'), { folder: '/private/atlas' }, 'Maps'), 'atlas', 'CONDUCTOR', 'talk-1');
const now = new Date('2026-01-01T00:00:00.000Z');

/** Answers with what `reply` makes of the shown text. */
function terminal(reply: (shown: string) => string | null) {
  let shown = '';
  return { shown: () => shown, flushTypeAhead: vi.fn(), close: vi.fn(),
    write: (text: string) => { shown += text; }, readLine: async () => reply(shown) };
}
const code = (shown: string) => /exactly: (\S+)/.exec(shown)![1]!;

it('shows the names, and records the yes for the typed code', async () => {
  const tty = terminal(code);
  expect(await allowNames(record, () => tty, now)).toEqual({ ...record, namesAllowedAt: now.toISOString() });
  expect(tty.shown()).toContain('Maps: atlas\n');
  expect(tty.shown()).toContain('The workstation checks which shared session conducts each repository.');
  expect(tty.shown()).not.toMatch(/private|talk-1/);
  expect(tty.flushTypeAhead).toHaveBeenCalled();
  expect(tty.close).toHaveBeenCalled();
});

it('takes anything else, no terminal or an empty record as a no', async () => {
  for (const reply of ['', 'yes', 'y', null]) {
    await expect(allowNames(record, () => terminal(() => reply), now)).rejects.toThrow('was not typed');
  }
  await expect(allowNames(record, () => { throw new Error('ENXIO'); }, now)).rejects.toThrow('at a terminal');
  await expect(allowNames(EMPTY_PORTFOLIO_RECORD, () => terminal(code), now)).rejects.toThrow('nothing to show');
});
