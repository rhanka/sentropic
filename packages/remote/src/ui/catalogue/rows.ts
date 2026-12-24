import type { ChatSession, ChatSessionGroup, Shape, Tone } from '../ds/contract.ts';
import type { MessageKey } from '../i18n/messages.ts';
import { t } from '../i18n/text.ts';
import { agentOf, hourOf, lineOf, readable, startOf, titleOf, workspaceOf } from './naming.ts';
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
  unknown: ['work.unknown', 'neutral', 'point'],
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

/** What is left of the context of a session, then of its quota. */
function factsOf(doc: Document, { context, quota }: Measured): string[] {
  const windows = quota?.map(({ kind, left, reset }) => {
    const window = t(doc, `quota.${kind}`);
    return left ? t(doc, 'quota.left', { left, window }) : t(doc, 'quota.over', { window, time: hourOf(doc, reset) });
  });
  return [
    ...(context === undefined ? [] : [t(doc, 'sessions.context', { left: context })]),
    ...(windows ? [t(doc, 'sessions.quota', { windows: windows.join(', ') })] : []),
  ];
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
  const titles = entries.map((entry) => nameOf(doc, entry));
  const several = new Set(entries.map(({ row }) => workspaceOf(row)).filter(Boolean)).size > 1;
  const stations = new Set(entries.map(({ nodeId }) => nodeId)).size > 1;
  const places = new Map(held.flatMap((group) => group.sessions.map(({ id }, index) => [id, { group: group.id, index }] as const)));
  const groups = { 'needs-you': [] as ChatSession[], others: [] as ChatSession[] };
  entries.forEach((entry, index) => {
    const { id, row, away, station, unread, pending } = entry;
    const title = titles[index];
    const workspace = workspaceOf(row);
    // A workstation is named only among others, and only once it has given its name: its identifier is never one.
    const detail = [stations && station, several && workspace !== title && workspace,
      titles.indexOf(title) !== titles.lastIndexOf(title) && startOf(doc, row)].filter(Boolean).join(' · ');
    const place = places.get(id)?.group ?? (needsYou(entry) ? 'needs-you' : 'others');
    const status = stateOf(entry);
    const finished = status === 'finished';
    // Of a session whose workstation is absent, only what names it stays. A finished one has no means any more, and takes no answer.
    const known = away ? undefined : measured(row);
    groups[place as keyof typeof groups].push({
      id, title, agent: agentOf(row) || undefined, status, note: noteOf(doc, entry, status) || undefined, disabled: closed(entry),
      model: known?.model, detail: detail || undefined, facts: known && !finished ? factsOf(doc, known) : undefined,
      preview: away ? undefined : lineOf(row.summary?.lastLine) || undefined, unread, pendingCount: (!finished && pending) || undefined,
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
