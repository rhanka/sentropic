/** The owner's typed yes: before it, no name of a portfolio, no label and no role leaves the workstation. */
import { runConsentPrompt, type ConsentTtyPort } from '../consent/tty-prompt.js';
import { sorted } from './edit.js';
import type { PortfolioRecord } from './record.js';
import { PortfolioError } from './store.js';

function statement(record: PortfolioRecord): string {
  const lines = sorted(record.portfolios).map(({ id, name }) => {
    const repositories = sorted(record.workspaces.filter(item => item.portfolioId === id)).map(({ label, seats }) =>
      seats.length > 0 ? `${label} (${seats.map(seat => seat.role.toLowerCase()).join(', ')})` : label);
    return `  ${name}: ${repositories.join(', ') || 'no repository'}`;
  });
  return ['Show these names on your Remote pages: portfolios, repositories and roles.', ...lines,
    '  For whom: you, signed in to the Remote site of this workstation, in the same organisation.',
    '  For which sessions: those that you share, now and later. Later changes of these names are shown too.',
    '  Never sent: folders, conversation identifiers, commands.'].join('\n');
}

/** Gives the record with the yes, or refuses. Without a terminal nobody can answer. */
export async function allowNames(record: PortfolioRecord, openTty: () => ConsentTtyPort, now: Date): Promise<PortfolioRecord> {
  if (record.portfolios.length === 0) throw new PortfolioError('The record has no portfolio: nothing to show.');
  let tty: ConsentTtyPort;
  try { tty = openTty(); } catch { throw new PortfolioError('Only the owner can answer, at a terminal. Nothing was changed.'); }
  const answer = await runConsentPrompt(tty, { sessionLabel: 'every shared session', statement: statement(record), source: 'human-rc-line' });
  if (!answer.approved) throw new PortfolioError('The code was not typed: the names stay on this workstation.');
  return { ...record, namesAllowedAt: now.toISOString() };
}
