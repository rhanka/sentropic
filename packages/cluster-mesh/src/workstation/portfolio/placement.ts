/** Where a session stands: a pure join of the private record and the facts of the live sessions. */
import type { PortfolioRecord } from './record.js';
import type { SeatPlacement } from './seats.js';

/** Private facts of one session of the list. Only `sid` and `parentSid` may leave the workstation. */
export interface SessionFacts {
  readonly sid: string;
  /** Live absolute folder of the tool's process. */
  readonly folder?: string;
  /** Git-confirmed repository identity, independent of the conductor journal. */
  readonly repository?: { readonly root: string; readonly id: string; readonly linked: boolean };
  readonly conversationId?: string;
  readonly parentSid?: string;
}

export interface SessionPlacement {
  readonly portfolioId?: string;
  readonly portfolioName?: string;
  readonly portfolioOrder?: number;
  readonly repoId?: string;
  readonly repoOrder?: number;
  readonly workspaceLabel?: string;
  /** Lower case, as the h2a panel shows it. */
  readonly role?: string;
  readonly parentSid?: string;
}

/** Above this number of rows the list has no room for the new fields. */
export const PLACEMENT_MAX_ROWS = 200;

const SID = /^[np]-[0-9a-f]{32}$/;

/**
 * `facts` holds one item per row of the list. The map holds only sessions with at least one field; it is
 * empty without a readable record, without the owner's yes, or above 200 rows.
 */
export function placeSessions(record: PortfolioRecord | null | undefined,
  facts: readonly SessionFacts[], seats?: ReadonlyMap<string, SeatPlacement>): ReadonlyMap<string, SessionPlacement> {
  const placed = new Map<string, SessionPlacement>();
  if (!record?.namesAllowedAt || facts.length > PLACEMENT_MAX_ROWS) return placed;
  const portfolios = new Map(record.portfolios.map(item => [item.id, item]));
  const workspaces = new Map(record.workspaces.map(item => [item.folder, item]));
  const sids = new Set(facts.map(item => item.sid));
  for (const item of facts) {
    const workspace = workspaces.get(item.repository?.root ?? item.folder ?? '');
    const portfolio = workspace && portfolios.get(workspace.portfolioId);
    const seat = seats?.get(item.sid);
    const role = seat?.conducts && !seat.unread && !item.repository?.linked ? 'conductor' : workspace?.seats.find(value =>
      value.conversationId === item.conversationId && value.role.toLowerCase() !== 'conductor')?.role.toLowerCase();
    const parent = item.parentSid;
    const placement: SessionPlacement = {
      ...(portfolio ? { portfolioId: portfolio.id, portfolioName: portfolio.name, portfolioOrder: portfolio.order } : {}),
      ...(item.repository ? { repoId: workspace?.id ?? item.repository.id } : {}),
      ...(workspace ? { workspaceLabel: workspace.label, ...(item.repository ? { repoOrder: workspace.order } : {}) } : {}),
      ...(role ? { role } : {}),
      ...(parent && parent !== item.sid && SID.test(parent) && sids.has(parent) ? { parentSid: parent } : {}),
    };
    if (Object.keys(placement).length > 0) placed.set(item.sid, placement);
  }
  return placed;
}
