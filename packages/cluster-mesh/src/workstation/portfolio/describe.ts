import { sorted } from './edit.js';
import type { PortfolioRecord } from './record.js';

/** The whole record, for the person at the terminal only: it shows folders and conversations. */
export function describe(record: PortfolioRecord): string[] {
  return [`Revision ${record.revision}. Names on the Remote pages: ${record.namesAllowedAt ? `shown since ${record.namesAllowedAt}` : 'not shown'}.`,
    ...sorted(record.portfolios).flatMap(({ id, name }, index) => [`${index + 1}. ${name}  [${id}]`,
      ...sorted(record.workspaces.filter(item => item.portfolioId === id)).map(item => `   ${item.label}${item.active ? '' : ' (inactive)'}` +
        `  ${item.folder}${item.seats.map(seat => `  ${seat.role.toLowerCase()} ${seat.conversationId}`).join('')}`)])];
}
