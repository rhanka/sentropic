import type { ChatSession, ChatSessionGroup, Shape, Tone } from '../ds/contract.ts';
import type { MessageKey } from '../i18n/messages.ts';
import { t } from '../i18n/text.ts';
import { agentOf, hourOf, lineOf, readable, startOf, titleOf } from './naming.ts';
import type { SessionRow } from './naming.ts';
import { measured } from './status.ts';
import type { Measured } from './status.ts';

/** One session of the list. `id` is a number of this page, never an identifier of the workstation. */
export interface Entry {
  readonly id: string;
  readonly nodeId: string;
  readonly row: SessionRow;
  /** The workstation is not connected: what it said last may be old. */
  readonly away: boolean;
  /** The name of the workstation, once it has given one. */
  readonly station?: string;
  /** The row that named the open session. Its name then holds, unless a person gives another one. */
  readonly named?: SessionRow;
  readonly unread?: boolean;
  /** The requests read in the open conversation. */
  readonly pending?: number;
  /** Its conversation is on screen, whatever the list says. */
  readonly read?: boolean;
  /** Its conversation was read here, under this same share. */
  readonly known?: boolean;
}

// The sign of each state, as in the pane of h2a, and its name. Red is « needs you », and nothing else is red.
const STATES = {
  finished: ['work.finished', 'neutral', 'close'],
  waiting: ['work.waiting', 'error', 'dot'], blocked: ['work.blocked', 'error', 'dot'], stuck: ['work.stuck', 'error', 'dot'],
  stalled: ['work.stalled', 'warning', 'dot'],
  working: ['work.working', 'info', 'play'],
  waiting_background: ['work.background', 'neutral', 'more'],
  paused: ['work.paused', 'neutral', 'close'], 'paused-loop': ['work.pausedLoop', 'neutral', 'pause'],
  suspended: ['work.suspended', 'neutral', 'pause'], armed: ['work.armed', 'neutral', 'loop'], idle: ['work.idle', 'neutral', 'circle'],
  open: ['work.open', 'neutral', 'point'], unknown: ['work.unknown', 'neutral', 'point'],
} as const satisfies Readonly<Record<string, readonly [MessageKey, Tone, Shape]>>;
export type State = keyof typeof STATES;
// The same state in the words of different workstations.
const SAME = new Map([
  ['running', 'working'], ['busy', 'working'], ['active', 'working'], ['au travail', 'working'], ['completed', 'done'], ['error', 'failed'],
  ['inactif', 'idle'], ['unknown', ''], ['shell', ''],
]);
// The words of an agent that a sign says already, then those that none says. Any other word is shown as sent.
const WORDS = new Map<string, MessageKey | undefined>([
  ['', undefined], ['working', undefined], ['waiting', undefined], ['idle', undefined], ['blocked', undefined], ['paused', undefined],
  ['done', 'work.done'], ['failed', 'work.failed'], ['out-of-tokens', 'work.out-of-tokens'],
]);

const each = <Value>(value: (state: readonly [MessageKey, Tone, Shape]) => Value): Readonly<Record<string, Value>> =>
  Object.fromEntries(Object.entries(STATES).map(([state, one]) => [state, value(one)]));
export const statusLabels = (doc: Document) => each(([key]) => t(doc, key));
export const statusTones = each(([, tone]) => tone);
export const statusSigns = each(([, , shape]) => shape);

export const openable = (row: SessionRow) => row.operable && !row.excluded && row.instanceStatus !== 'revoked';

/** Nothing opens on an absent workstation. The open session stays within reach: the way back to it is its row. */
export const closed = ({ row, away, named }: Pick<Entry, 'row' | 'away' | 'named'>) => !openable(row) || (away && !named);

/** What the agent of a session says of its work. */
function declaredOf(row: SessionRow): string {
  const word = readable(row.workStatus).toLowerCase();
  return SAME.get(word) ?? word;
}

/** The sign of a session: the first one that fits. What is measured comes before what the agent says, except when it says that it is blocked. */
export function stateOf({ row, away, pending }: Pick<Entry, 'row' | 'away' | 'pending'>): State {
  const declared = declaredOf(row);
  const { activity, loop } = measured(row, declared);
  if (activity === 'finished' || (declared === 'done' && !openable(row))) return 'finished';
  // What an absent workstation said last may be old, and nobody follows a session that is not shared.
  if (away || !openable(row)) return 'unknown';
  if (pending || activity === 'waiting_human') return 'waiting';
  if (declared === 'blocked') return 'blocked';
  if (activity !== 'idle' && activity !== 'unknown') return activity;
  const looped = loop === 'none' ? undefined : loop;
  if (declared === 'paused') return looped ? 'paused-loop' : 'paused';
  return activity === 'idle' ? looped ?? 'idle' : 'unknown';
}

export const needsYou = (entry: Entry) => STATES[stateOf(entry)][1] === 'error';

/** What no sign says of a session, in words. */
function noteOf(doc: Document, { row, away }: Entry, state: State): string {
  if (row.excluded) return t(doc, 'sessions.sharingOff');
  if (state === 'finished') return '';
  if (!openable(row)) return t(doc, 'sessions.unavailable');
  if (away) return t(doc, 'work.away');
  const word = declaredOf(row);
  const key = WORDS.get(word);
  return key ? t(doc, key) : WORDS.has(word) ? '' : word;
}

/** The tools whose conversation can be read here. */
const READS = /^(claude|codex|vibe|muse)$/i;
/** A session that runs, and that opens. */
const runs = (entry: Entry) => !closed(entry) && !entry.away && stateOf(entry) !== 'finished';
/** Its workstation refuses its conversation. */
const unreadable = (entry: Entry) => entry.row.canRead === false && !entry.read && runs(entry);
/** Its workstation has not said yet. One that says nothing of any session is not judged. */
const unconfirmed = (entry: Entry) => entry.row.canRead === undefined && entry.row.canSend !== undefined && !entry.known &&
  READS.test(agentOf(entry.row)) && runs(entry);

/** What the person has to know before a tap. A finished session and one of an absent workstation have their own look. */
function markOf(doc: Document, entry: Entry, state: State): ChatSession['mark'] {
  if (entry.row.excluded) return { text: t(doc, 'sessions.sharingOff'), alone: true };
  if (state === 'finished' || entry.away) return undefined;
  if (!openable(entry.row)) return { text: t(doc, 'sessions.unavailable'), alone: true };
  if (unreadable(entry)) return { text: t(doc, 'sessions.unreadable'), alone: state === 'unknown', shown: 'wide' };
  return unconfirmed(entry) ? { text: t(doc, 'sessions.unconfirmed'), alone: false, shown: 'never' } : undefined;
}

/** The means of a session and the work around it. A finished one has none any more, and nobody follows one that does not open. */
const figuresOf = (entry: Entry): Partial<Measured> =>
  entry.away || !openable(entry.row) || stateOf(entry) === 'finished' ? {} : measured(entry.row);

function factsOf(doc: Document, { context, quota, seat, messages, gateway, jobs }: Partial<Measured>): string[] {
  const windows = quota?.map(({ kind, left, reset }) => {
    const window = t(doc, `quota.${kind}`);
    return left ? t(doc, 'quota.left', { left, window }) : t(doc, 'quota.over', { window, time: hourOf(doc, reset) });
  });
  // In this order the short ones share a line on a phone.
  return [
    context !== undefined && t(doc, 'sessions.context', { left: context }),
    windows && t(doc, 'sessions.quota', { windows: windows.join(', ') }),
    seat && t(doc, 'sessions.seat', { seat }),
    gateway && t(doc, 'sessions.gateway', { state: t(doc, `gateway.${gateway}`) }),
    messages !== undefined && (messages ? t(doc, 'sessions.messages', { count: messages }) : t(doc, 'sessions.messagesNone')),
    jobs && (jobs.open || jobs.attention ? t(doc, 'sessions.jobs', jobs) : t(doc, 'sessions.jobsNone')),
  ].filter((text) => typeof text === 'string');
}

/** What a person has to know of these figures, once for all the rows, and only of those that a row shows. */
export function legendOf(doc: Document, entries: readonly Entry[]): string {
  const shown = entries.map(figuresOf);
  const keys: MessageKey[] = [];
  if (shown.some(({ messages, gateway, jobs }) => messages !== undefined || gateway || jobs)) keys.push('sessions.sampled');
  if (shown.some(({ jobs }) => jobs?.open && jobs.attention)) keys.push('sessions.overlap');
  if (shown.some(({ seat }) => seat)) keys.push('sessions.seats');
  const count = entries.filter(unreadable).length;
  const some = count ? t(doc, count === 1 ? 'sessions.unreadableOne' : 'sessions.unreadableMany', { count }) : '';
  return [[some, t(doc, keys)].filter(Boolean).join(' '), entries.length ? t(doc, 'sessions.sharedOnly') : ''].filter(Boolean).join('\n');
}

export function nameOf(doc: Document, { row, named }: Pick<Entry, 'row' | 'named'>): string {
  const now = titleOf(doc, row);
  return now.given || !named ? now.title : titleOf(doc, named).title;
}

/**
 * The rows of the list: the sessions that wait for the person, then the others. A row that is under
 * a finger or has the focus must not move: `held` is then the list on screen, which keeps the places.
 */
export function sessionGroups(doc: Document, entries: readonly Entry[], omitted: number, held: readonly ChatSessionGroup[] = []): ChatSessionGroup[] {
  const localIds = new Map(entries.map(({ nodeId, row, id }) => [JSON.stringify([nodeId, row.sid]), id]));
  // The site lists by identifier when it connects: a session that comes later takes the same place at once.
  const ranks = new Map([...entries].sort((left, right) =>
    Number(left.nodeId > right.nodeId) - Number(left.nodeId < right.nodeId) || Number(left.row.sid > right.row.sid) - Number(left.row.sid < right.row.sid))
    .map(({ id }, index) => [id, index]));
  const titles = entries.map((entry) => nameOf(doc, entry));
  const stations = new Set(entries.map(({ nodeId }) => nodeId)).size > 1;
  const places = new Map(held.flatMap((group) => group.sessions.map(({ id }, index) => [id, { group: group.id, index }] as const)));
  const groups = { 'needs-you': [] as ChatSession[], others: [] as ChatSession[] };
  entries.forEach((entry, index) => {
    const { id, row, away, station, unread, pending } = entry;
    const title = titles[index];
    const workspace = readable(row.workspaceName, row.workspaceId);
    // A workstation is named only among others, and only once it has given its name: its identifier is never one.
    const detail = [stations && station,
      titles.indexOf(title) !== titles.lastIndexOf(title) && startOf(doc, row)].filter(Boolean).join(' · ');
    const place = places.get(id)?.group ?? (needsYou(entry) ? 'needs-you' : 'others');
    const status = stateOf(entry);
    // Of a session whose workstation is absent, only what names it stays.
    const known = away ? undefined : measured(row);
    const figures = figuresOf(entry);
    groups[place as keyof typeof groups].push({
      stationId: entry.nodeId, stationName: station,
      role: readable(row.role) || undefined,
      parentId: row.parentSid && localIds.get(JSON.stringify([entry.nodeId, row.parentSid])),
      portfolioName: readable(row.portfolioName, row.portfolioId) || undefined,
      portfolioId: typeof row.portfolioId === 'string' && row.portfolioId.trim() ? row.portfolioId : undefined,
      portfolioOrder: row.portfolioOrder, repoId: readable(row.workspaceLabel, row.repoId) ? row.repoId : undefined, repoOrder: row.repoOrder,
      received: ranks.get(id), unshared: row.excluded || undefined, mark: markOf(doc, entry, status),
      // A repository label is specific to this share, even when a personal workspace ID is shared.
      workspaceId: workspace ? row.workspaceId : undefined, workspaceName: workspace || readable(row.workspaceLabel, row.workspaceId),
      id, title, agent: agentOf(row) || undefined, status, note: noteOf(doc, entry, status) || undefined, disabled: closed(entry),
      model: known?.model, served: figures.served && t(doc, 'sessions.served', { model: figures.served }),
      detail: detail || undefined, facts: factsOf(doc, figures),
      preview: away ? undefined : lineOf(row.summary?.lastLine) || undefined, unread,
      // Nobody answers a session that is finished.
      pendingCount: (status !== 'finished' && pending) || undefined,
      relativeTime: hourOf(doc, known?.progress, undefined, true) || undefined,
    });
  });
  const at = ({ id }: ChatSession) => places.get(id)?.index ?? places.size;
  const shown = [
    { id: 'needs-you', label: t(doc, 'sessions.needsYou'), sessions: groups['needs-you'] },
    { id: 'others', label: t(doc, 'sessions.others'), sessions: groups.others, omittedCount: omitted || undefined },
  ].filter(({ sessions, omittedCount }) => sessions.length || omittedCount);
  for (const { sessions } of shown) sessions.sort((left, right) => at(left) - at(right));
  // One group alone needs no heading.
  return shown.length > 1 ? shown : shown.map((group) => ({ ...group, label: '' }));
}
