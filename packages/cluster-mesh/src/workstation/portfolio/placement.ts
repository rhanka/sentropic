/** Where a session stands: a pure join of the private record and the facts of the live sessions. */
import type { PortfolioRecord, PortfolioWorkspace } from './record.js';

/** Private facts of one session of the list. Only `sid` and `parentSid` may leave the workstation. */
export interface SessionFacts {
  readonly sid: string;
  /** Live absolute folder of the tool's process. */
  readonly folder?: string;
  /** `ws:` identity of that folder. */
  readonly gitId?: string;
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

function home(workspaces: readonly PortfolioWorkspace[], { folder, gitId }: SessionFacts): PortfolioWorkspace | undefined {
  let best: PortfolioWorkspace | undefined;
  for (const item of workspaces) {
    if ((folder === item.folder || folder?.startsWith(`${item.folder}/`)) &&
        item.folder.length > (best?.folder.length ?? 0)) best = item;
  }
  if (best || !gitId) return best;
  const same = workspaces.filter(item => item.gitId === gitId);
  return same.length === 1 ? same[0] : undefined;
}

/**
 * `facts` holds one item per row of the list. The map holds only sessions with at least one field; it is
 * empty without a readable record, without the owner's yes, or above 200 rows.
 */
export function placeSessions(record: PortfolioRecord | null | undefined,
  facts: readonly SessionFacts[]): ReadonlyMap<string, SessionPlacement> {
  const placed = new Map<string, SessionPlacement>();
  if (!record?.namesAllowedAt || facts.length > PLACEMENT_MAX_ROWS) return placed;
  const portfolios = new Map(record.portfolios.map(item => [item.id, item]));
  const sids = new Set(facts.map(item => item.sid));
  for (const item of facts) {
    const repo = home(record.workspaces, item);
    const portfolio = repo && portfolios.get(repo.portfolioId);
    const seat = item.conversationId === undefined ? undefined
      : repo?.seats.find(value => value.conversationId === item.conversationId);
    const parent = item.parentSid;
    const placement: SessionPlacement = {
      ...(portfolio ? { portfolioId: portfolio.id, portfolioName: portfolio.name, portfolioOrder: portfolio.order } : {}),
      ...(repo ? { repoId: repo.id, repoOrder: repo.order, workspaceLabel: repo.label } : {}),
      ...(seat ? { role: seat.role.toLowerCase() } : {}),
      ...(parent && parent !== item.sid && SID.test(parent) && sids.has(parent) ? { parentSid: parent } : {}),
    };
    if (Object.keys(placement).length > 0) placed.set(item.sid, placement);
  }
  return placed;
}
