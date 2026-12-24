import type { ChatSession, ChatSessionGroup, Tone } from '../ds/contract.ts';
import type { MessageKey } from '../i18n/messages.ts';
import { t } from '../i18n/text.ts';
import { agentOf, lineOf, readable, startOf, titleOf, workspaceOf } from './naming.ts';
import type { SessionRow } from './naming.ts';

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

// What a person has to know of a session. A quiet one, or one whose state is unknown, says nothing.
const STATES = {
  waiting: ['work.waiting', 'warning'], blocked: ['work.blocked', 'warning'], 'out-of-tokens': ['work.out-of-tokens', 'warning'],
  failed: ['work.failed', 'error'], working: ['work.working', 'info'], paused: ['work.paused', 'neutral'], done: ['work.done', 'success'],
  away: ['work.away', 'neutral'], off: ['sessions.sharingOff', 'neutral'], closed: ['sessions.unavailable', 'neutral'],
} as const satisfies Readonly<Record<string, readonly [MessageKey, Tone]>>;
const NEEDS_YOU: readonly string[] = ['waiting', 'blocked'];
// The same state in the words of different workstations. Any other word is shown as sent.
const SAME = new Map([
  ['running', 'working'], ['busy', 'working'], ['active', 'working'], ['au travail', 'working'], ['completed', 'done'], ['error', 'failed'],
  ['idle', ''], ['inactif', ''], ['unknown', ''], ['shell', ''],
]);

export const statusTones: Readonly<Record<string, Tone>> = Object.fromEntries(Object.entries(STATES).map(([state, [, tone]]) => [state, tone]));
export const statusLabels = (doc: Document): Readonly<Record<string, string>> =>
  Object.fromEntries(Object.entries(STATES).map(([state, [key]]) => [state, t(doc, key)]));

export const openable = (row: SessionRow) => row.operable && !row.excluded && row.instanceStatus !== 'revoked';

/** Nothing opens on an absent workstation. The open session stays within reach: the way back to it is its row. */
export const closed = ({ row, away, named }: Pick<Entry, 'row' | 'away' | 'named'>) => !openable(row) || (away && !named);

export function stateOf({ row, away, pending }: Omit<Entry, 'id' | 'nodeId'>): string {
  if (!openable(row)) return row.excluded ? 'off' : 'closed';
  if (away) return 'away';
  if (pending) return 'waiting';
  const word = readable(row.workStatus).toLowerCase();
  const declared = SAME.get(word) ?? word;
  // Its workstation alone knows that a session is out of tokens or has failed.
  if (declared && declared !== 'working') return declared;
  // The conversation is fresher than the word of the workstation.
  const read = row.summary?.state ?? 'unknown';
  return read === 'waiting' ? read : read === 'busy' || (declared && read === 'unknown') ? 'working' : '';
}

export const needsYou = (entry: Entry) => NEEDS_YOU.includes(stateOf(entry));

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
    groups[place as keyof typeof groups].push({
      id, title, agent: agentOf(row) || undefined, status: stateOf(entry) || undefined, disabled: closed(entry), detail: detail || undefined,
      preview: away ? undefined : lineOf(row.summary?.lastLine) || undefined, unread, pendingCount: pending || undefined,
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
