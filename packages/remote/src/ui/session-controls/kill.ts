import { isDecimalStateGeneration } from '../catalogue/conn-state.ts';
import type { MessageKey } from '../i18n/messages.ts';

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

// Each fact renders on its own line, and the status line joins them: never an absolute claim.
export function killFacts(result: KillResult): readonly MessageKey[] {
  return [
    'stop.fenced',
    result.persisted ? 'stop.persisted' : 'stop.notPersisted',
    result.workstationAcked ? 'stop.acked' : 'stop.notAcked',
  ];
}
