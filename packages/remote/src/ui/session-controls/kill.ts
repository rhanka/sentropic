import { isDecimalStateGeneration } from '../catalogue/conn-state.ts';
import { hourOf } from '../catalogue/naming.ts';
import type { MessageKey } from '../i18n/messages.ts';
import { localeOf } from '../i18n/text.ts';
import type { Values } from '../i18n/text.ts';

// `POST /api/v1/kill` answers `200 { fenced, persisted, workstationAcked, stateGeneration }`
// within ≤ 2 s whatever the state of PostgreSQL (§4.3.3): local fence, confirmed persistence,
// workstation acknowledgement. The last one is not shown: today it is false for a workstation that did stop.
export interface KillResult {
  readonly fenced: true;
  readonly persisted: boolean;
  readonly workstationAcked: boolean;
  readonly stateGeneration: string | null;
}

export const KILL_PATH = '/api/v1/kill' as const;

/**
 * Validates the kill response. `stateGeneration` stays a decimal string — never a JS number —
 * and `fenced` must be literally true: a kill that did not fence locally is not a kill.
 */
export function readKillResult(payload: unknown): KillResult | null {
  if (!payload || typeof payload !== 'object') return null;
  const record = payload as Record<string, unknown>;
  if (record.fenced !== true) return null;
  if (typeof record.persisted !== 'boolean' || typeof record.workstationAcked !== 'boolean') return null;
  const stateGeneration = record.stateGeneration;
  if (stateGeneration !== null && stateGeneration !== undefined && !isDecimalStateGeneration(stateGeneration)) {
    return null;
  }
  return {
    fenced: true,
    persisted: record.persisted,
    workstationAcked: record.workstationAcked,
    stateGeneration: stateGeneration === undefined ? null : (stateGeneration as string),
  };
}

/** When everything was stopped, as a person says it: the hour alone for today. */
export function stoppedAt(doc: Document, at?: number, now = new Date()): { readonly key: MessageKey; readonly values?: Values } {
  if (at === undefined) return { key: 'stop.done' };
  const date = new Date(at);
  const time = hourOf(doc, at, date);
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (date.toDateString() === now.toDateString()) return { key: 'stop.doneAt', values: { time } };
  if (date.toDateString() === yesterday.toDateString()) return { key: 'stop.doneYesterday', values: { time } };
  const day = new Intl.DateTimeFormat(localeOf(doc), { day: 'numeric', month: 'long' }).format(date);
  return { key: 'stop.doneOn', values: { day, time } };
}

/** The site has written the stop and applies it, is still writing it, had it lifted since, or knows its number for something else. */
export type StopAnswer = 'confirmed' | 'writing' | 'lifted' | 'conflict';

/**
 * What an answer to `POST /api/v1/kill` says of one order. A stop is confirmed by nothing less than all of `ok`, `fenced`,
 * `persisted` and `enforced`, under its own number. Nothing: this answer settles nothing. A site that is stopped says nothing
 * of its workstation: `workstationAcked` belongs to the removal of one.
 */
export function readStopAnswer(status: number, payload: unknown, orderId: string): StopAnswer | undefined {
  if (!payload || typeof payload !== 'object') return undefined;
  const { orderId: named, code, ok, fenced, persisted, enforced, stateGeneration } = payload as Record<string, unknown>;
  if (named !== orderId) return undefined;
  if (status === 200) {
    return ok === true && fenced === true && persisted === true && enforced === true && isDecimalStateGeneration(stateGeneration)
      ? 'confirmed' : undefined;
  }
  if (status === 503) return code === 'stop-pending' ? 'writing' : undefined;
  return status !== 409 ? undefined : code === 'order-lifted' ? 'lifted' : code === 'order-conflict' ? 'conflict' : undefined;
}
