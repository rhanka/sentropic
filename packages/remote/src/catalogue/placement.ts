/**
 * Where a session stands on the owner's workstation, and what its page can do.
 * For display only: no right, no opening and no typing depends on these fields.
 */
export interface Placement {
  readonly portfolioId?: string;
  readonly portfolioName?: string;
  readonly portfolioOrder?: number;
  /** A repository of the workstation's own list. Never compared with a verified `workspaceId`. */
  readonly repoId?: string;
  readonly repoOrder?: number;
  readonly role?: string;
  readonly parentSid?: string;
  /** A typed message reaches the session. */
  readonly canSend?: boolean;
  /** Questions and permissions can be answered from the page. */
  readonly canAnswer?: boolean;
  /** The conversation can be read. */
  readonly canRead?: boolean;
}

const ulid = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(value);
const order = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 999;
/** One line that a person can read whole: no control, direction or invisible sign. */
const line = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length <= max && value.trim() !== '' &&
  !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value) &&
  Buffer.byteLength(value) <= max && Buffer.byteLength(JSON.stringify(value)) - 2 <= max;

/**
 * Reads the fields of a row that came from the workstation. A bad value removes
 * its field, and the three portfolio fields together. It never removes the row.
 */
export function placementOf(row: { readonly [Key in keyof Placement]?: unknown } & { readonly sid: string }): Placement {
  const { portfolioId, portfolioName, portfolioOrder, repoId, repoOrder, role, parentSid } = row;
  return {
    ...(ulid(portfolioId) && line(portfolioName, 64) && (portfolioOrder === undefined || order(portfolioOrder)) && {
      portfolioId, portfolioName, ...(portfolioOrder !== undefined && { portfolioOrder }),
    }),
    ...(ulid(repoId) && { repoId, ...(order(repoOrder) && { repoOrder }) }),
    ...(line(role, 40) && { role }),
    ...(typeof parentSid === 'string' && /^[np]-[0-9a-f]{32}$/.test(parentSid) && parentSid !== row.sid && { parentSid }),
    ...(typeof row.canSend === 'boolean' && { canSend: row.canSend }),
    ...(typeof row.canAnswer === 'boolean' && { canAnswer: row.canAnswer }),
    ...(typeof row.canRead === 'boolean' && { canRead: row.canRead }),
  };
}
