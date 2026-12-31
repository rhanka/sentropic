import type { CatalogueRow } from '../../catalogue/read-model.ts';
import { localeOf, t } from '../i18n/text.ts';

/** What a workstation adds to a row once it reads the conversation. Any of it can be missing. */
export interface SessionSummary {
  /** The title of the conversation, else its first message. One line. */
  readonly name?: string;
  readonly state?: 'idle' | 'busy' | 'waiting' | 'shell' | 'unknown';
  /** The last visible line of the conversation. */
  readonly lastLine?: string;
  // What it measures, as it came: `status.ts` drops each field that is not in its form.
  readonly activity?: unknown;
  readonly loop?: unknown;
  readonly lastProgressAt?: unknown;
  readonly model?: unknown;
  readonly contextUsed?: unknown;
  readonly quota?: unknown;
  readonly seat?: unknown;
  readonly messages?: unknown;
  readonly gateway?: unknown;
  readonly served?: unknown;
  readonly jobs?: unknown;
}
export type SessionRow = CatalogueRow & {
  readonly summary?: SessionSummary;
};

/** An explicit role or session name can precede a distinct conversation title. */
export function captionOf(row: SessionRow, title: string, named: SessionRow) {
  const role = readable(row.role);
  const subject = readable(row.summary?.name, row.sid);
  if (isConductor(role)) {
    const repository = workspaceOf(row) || workspaceOf(named);
    const heading = givenOf(row) || givenOf(named) || subject || readable(named.summary?.name, named.sid);
    if (!repository) return { name: heading || title, subject: '' };
    return { name: repository, subject: same(repository, heading) ? '' : heading, repository: true };
  }
  const name = role || readable(row.name, row.sid);
  if (name && subject && !same(name, subject) && (role || name === title)) return { name, subject };
  if (role && !same(role, title)) return { name: role, subject: title };
  return { name: title, subject: '' };
}

const LONGEST = 80;
const UNSEEN = /[\p{Cc}\u200e\u200f\u2028-\u202e\u2066-\u2069]+/gu;
const PATH = /^(?:~?|\.{1,2}|[a-z]:)[/\\]/i;
// A whole name that is one identifier once its separators are gone: a number, a hash, a ULID.
const IDENTIFIER = /^(?:\d+|[0-9a-f]{8,}|[0-7][0-9a-hjkmnp-tv-z]{25})$/i;
// One word of a name: a UUID, a ULID, a hash of digits and letters, a long number or a timestamp.
// A short number stays, it means something to a person: « Revue PR 1342 ».
const TECHNICAL = /(?:^|[\s._:#@/([-]+)(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-7][0-9a-hjkmnp-tv-z]{25}|(?=[a-f]*\d)(?=\d*[a-f])[0-9a-f]{7,}|\d{8,}(?:[._-]\d{4,6})?)(?![\p{L}\p{N}])[)\]]?/giu;
const EDGES = /^[\s._:#@/-]+|[\s._:#@/-]+$/g;
const REPEATED = /^(.+?)(?:[\s·:/_-]+\1)+$/iu;
const AGENTS = /^(claude|codex|gemini|muse|vibe)(?![a-z])/i;
// What the name of a workstation cannot hold: a control, a hidden sign, a broken letter, a line end.
const UNFIT = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
const encoder = new TextEncoder();

/** One visible line of a text that comes from a workstation. */
export const lineOf = (value: unknown): string =>
  typeof value === 'string' ? value.slice(0, 512).replace(UNSEEN, ' ').replace(/\s+/g, ' ').trim() : '';

/** The words of a name, without what only a machine reads. Empty when nothing else is left. */
export function readable(value: unknown, id?: string): string {
  let name = value === id ? '' : lineOf(value);
  if (PATH.test(name)) name = name.split(/[/\\]+/).filter(Boolean).at(-1) ?? '';
  const words = name.replace(TECHNICAL, '');
  // What an identifier leaves behind. A name without one keeps its own signs: « Passage à C# ».
  if (words !== name) name = words.replace(EDGES, '');
  name = name.replace(REPEATED, '$1');
  const bare = name.replace(/[^\p{L}\p{N}\p{So}]+/gu, '');
  if (!bare || name === id || IDENTIFIER.test(bare)) return '';
  const letters = [...name];
  return letters.length <= LONGEST ? name : letters.slice(0, LONGEST - 1).join('').replace(/\s+\S*$/, '') + '…';
}

/**
 * The name that a person chose for a workstation, whole or not at all: up to 64 bytes on one line. Empty
 * when it is not one, and nothing else stands in for it.
 */
export function stationOf(value: unknown, nodeId: string): string {
  if (typeof value !== 'string' || UNFIT.test(value) || encoder.encode(value).length > 64) return '';
  const name = value.trim();
  const bare = name.replace(/[^\p{L}\p{N}\p{So}]+/gu, '');
  const technical = IDENTIFIER.test(bare) || name.replace(TECHNICAL, '') !== name || name.toLowerCase() === nodeId.toLowerCase();
  return bare && !technical ? name : '';
}

/** Whether two names say the same thing, whatever their case, accents and separators. */
const same = (left: string, right: string) => {
  const fold = (name: string) => name.normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  return fold(left) !== '' && fold(left) === fold(right);
};

export const isConductor = (role = '') => role.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase() === 'conductor';

export const workspaceOf = (row: SessionRow) =>
  readable(row.workspaceName, row.workspaceId) || readable(row.workspaceLabel, row.workspaceId);

/** Where a session stands on its workstation: its portfolio, then its repository. Nothing without a portfolio. */
export function placeOf(row: SessionRow): string {
  const portfolio = readable(row.portfolioName, row.portfolioId);
  return portfolio && [portfolio, workspaceOf(row)].filter(Boolean).join(' › ');
}

/** Claude, Codex… and any other tool as its workstation names it. */
export function agentOf(row: SessionRow): string {
  const host = readable(row.cliHost);
  const known = AGENTS.exec(host)?.[1];
  return known ? known[0].toUpperCase() + known.slice(1).toLowerCase() : host;
}

const HOUR = { hour: '2-digit', minute: '2-digit' } as const;
const DAY = { day: 'numeric', month: 'short' } as const;

/** An hour of today. Of another day: that day with its hour, or the day alone where there is little room. */
export function hourOf(doc: Document, time: string | number | undefined, now = new Date(), brief = false): string {
  const date = new Date(time ?? NaN);
  if (Number.isNaN(date.getTime())) return '';
  const form = date.toDateString() === now.toDateString() ? HOUR : brief ? DAY : { ...DAY, ...HOUR };
  return new Intl.DateTimeFormat(localeOf(doc), form).format(date);
}

/** The hour a session started. */
export const startOf = (doc: Document, row: SessionRow, now?: Date) => hourOf(doc, row.startedAt, now);

/** The name that a person gave to a session. One that only repeats the workspace or the tool is not one. */
function givenOf(row: SessionRow): string {
  const name = readable(row.name, row.sid);
  return same(name, workspaceOf(row)) || same(name, agentOf(row)) ? '' : name;
}
/** Whether a row names its session by itself, without its workspace or its start. */
export const titled = (row: SessionRow) => !!(givenOf(row) || readable(row.summary?.name, row.sid));

/**
 * The one name of a session: the one a person gave, else the title of its conversation, else its
 * workspace, else the time it started. No identifier is ever shown (R1).
 */
export function titleOf(doc: Document, row: SessionRow, now?: Date): { readonly title: string; readonly given: boolean } {
  const workspace = workspaceOf(row);
  const name = givenOf(row);
  if (name) return { title: name, given: true };
  const start = startOf(doc, row, now);
  return { given: false, title: readable(row.summary?.name, row.sid) || workspace ||
    (start ? t(doc, 'sessions.startedAt', { time: start }) : t(doc, 'sessions.unnamed')) };
}
