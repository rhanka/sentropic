import { isDecimalStateGeneration } from '../catalogue/conn-state.ts';
import { hourOf } from '../catalogue/naming.ts';
import type { MessageKey } from '../i18n/messages.ts';
import { localeOf } from '../i18n/text.ts';
import type { Values } from '../i18n/text.ts';

// `POST /api/v1/kill` answers `200 { fenced, persisted, workstationAcked, stateGeneration }`
// within ≤ 2 s whatever the state of PostgreSQL (§4.3.3). The three facts are reported
// separately: local fence, confirmed persistence, workstation acknowledgement.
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

// Each fact renders on its own line, and the status line joins them: never an absolute claim.
export function killFacts(result: KillResult): readonly MessageKey[] {
  return [
    'stop.fenced',
    result.persisted ? 'stop.persisted' : 'stop.notPersisted',
    result.workstationAcked ? 'stop.acked' : 'stop.notAcked',
  ];
}
