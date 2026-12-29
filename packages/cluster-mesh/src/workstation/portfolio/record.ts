/** The private record of portfolios, workspaces and seats. It arranges a display and grants no right. */
import { isAbsolute, resolve } from 'node:path';
import { trunkLabelJcsBytes, trunkLabelUtf8Bytes, TRUNK_LABEL_MAX_JCS_BYTES, TRUNK_LABEL_MAX_UTF8_BYTES } from '../../trunk/index.js';
import { H2A_ROLES, type H2ARole } from '../local/h2a/types.js';

export type Role = H2ARole;

export interface Seat {
  readonly role: Role;
  /** Private: never sent. */
  readonly conversationId: string;
}

export interface Portfolio {
  readonly id: string;
  readonly name: string;
  readonly order: number;
}

export interface PortfolioWorkspace {
  readonly id: string;
  readonly portfolioId: string;
  readonly label: string;
  readonly order: number;
  readonly active: boolean;
  /** Private: absolute resolved path, never sent. */
  readonly folder: string;
  /** Private: the local `ws:` git identity, never sent. */
  readonly gitId?: string;
  readonly seats: readonly Seat[];
}

export interface PortfolioRecord {
  readonly version: 1;
  /** One more at each write. */
  readonly revision: number;
  /** The owner's typed yes. Null: nothing new leaves the workstation. */
  readonly namesAllowedAt: string | null;
  readonly portfolios: readonly Portfolio[];
  readonly workspaces: readonly PortfolioWorkspace[];
}

export const PORTFOLIO_RECORD_MAX_BYTES = 256 * 1024;
export const MAX_PORTFOLIOS = 64;
export const MAX_WORKSPACES = 512;
export const MAX_ORDER = 999;

export const EMPTY_PORTFOLIO_RECORD: PortfolioRecord = { version: 1, revision: 0, namesAllowedAt: null, portfolios: [], workspaces: [] };

const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const GIT_ID = /^ws:[0-9a-f]{64}$/;
const CONVERSATION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
// Control, format (direction and invisible signs), line and paragraph separators, lone surrogates.
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u;

export const isUlid = (value: unknown): value is string => typeof value === 'string' && ULID.test(value);
export const isOrder = (value: unknown): value is number => Number.isInteger(value) && Number(value) >= 0 && Number(value) <= MAX_ORDER;
export const isRole = (value: unknown): value is Role => (H2A_ROLES as readonly unknown[]).includes(value);
export const isConversationId = (value: unknown): value is string => typeof value === 'string' && CONVERSATION_ID.test(value);
export const isFolder = (value: unknown): value is string =>
  typeof value === 'string' && value !== '/' && isAbsolute(value) && resolve(value) === value && !value.includes('\0');

/** One visible line of 1 to 64 bytes, also once escaped in JSON. */
export function isDisplayName(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && value.trim() === value && !HIDDEN.test(value) &&
    trunkLabelUtf8Bytes(value) <= TRUNK_LABEL_MAX_UTF8_BYTES && trunkLabelJcsBytes(value) <= TRUNK_LABEL_MAX_JCS_BYTES;
}

/** A name that a person or a list gives: never in the form of an identifier, which finds its owner first. */
export const isGivenName = (value: unknown): value is string => isDisplayName(value) && !isUlid(value);

function exact(value: unknown, required: readonly string[], optional: readonly string[] = []): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return required.every(key => Object.hasOwn(value, key)) &&
    Object.keys(value).every(key => required.includes(key) || optional.includes(key));
}

const unique = (values: readonly string[]) => new Set(values).size === values.length;

const isSeat = (value: unknown): value is Seat =>
  exact(value, ['role', 'conversationId']) && isRole(value.role) && isConversationId(value.conversationId);

const isPortfolio = (value: unknown): value is Portfolio =>
  exact(value, ['id', 'name', 'order']) && isUlid(value.id) && isDisplayName(value.name) && isOrder(value.order);

const isWorkspace = (value: unknown): value is PortfolioWorkspace =>
  exact(value, ['id', 'portfolioId', 'label', 'order', 'active', 'folder', 'seats'], ['gitId']) &&
  isUlid(value.id) && isUlid(value.portfolioId) && isDisplayName(value.label) && isOrder(value.order) &&
  typeof value.active === 'boolean' && isFolder(value.folder) &&
  (value.gitId === undefined || (typeof value.gitId === 'string' && GIT_ID.test(value.gitId))) &&
  Array.isArray(value.seats) && value.seats.every(isSeat) &&
  unique(value.seats.map(seat => seat.conversationId));

const isDate = (value: unknown): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value));

/** One bad field makes the whole record unreadable: null, never an exception. */
export function checkPortfolioRecord(value: unknown): PortfolioRecord | null {
  if (!exact(value, ['version', 'revision', 'namesAllowedAt', 'portfolios', 'workspaces']) || value.version !== 1) return null;
  const { revision, namesAllowedAt, portfolios, workspaces } = value;
  if (!Number.isSafeInteger(revision) || Number(revision) < 0 || !(namesAllowedAt === null || isDate(namesAllowedAt))) return null;
  if (!Array.isArray(portfolios) || portfolios.length > MAX_PORTFOLIOS || !portfolios.every(isPortfolio)) return null;
  if (!Array.isArray(workspaces) || workspaces.length > MAX_WORKSPACES || !workspaces.every(isWorkspace)) return null;
  const ids = new Set(portfolios.map(item => item.id));
  if (!unique([...portfolios, ...workspaces].map(item => item.id)) || !unique(portfolios.map(item => item.name)) ||
      !unique(workspaces.map(item => item.folder)) || !workspaces.every(item => ids.has(item.portfolioId))) return null;
  return { version: 1, revision: Number(revision), namesAllowedAt, portfolios, workspaces };
}

export function parsePortfolioRecord(raw: string): PortfolioRecord | null {
  if (Buffer.byteLength(raw, 'utf8') > PORTFOLIO_RECORD_MAX_BYTES) return null;
  try { return checkPortfolioRecord(JSON.parse(raw)); } catch { return null; }
}
