import { isDecimalStateGeneration } from '../catalogue/conn-state.ts';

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

// Each fact renders on its own line; the UI never collapses them into one status.
export const killFactCopy = {
  fenced: 'Arrêt actif sur ce broker.',
  persistedYes: 'Arrêt enregistré.',
  persistedNo: 'Arrêt pas encore enregistré.',
  ackedYes: 'Poste de travail confirmé.',
  ackedNo: 'Poste de travail non confirmé.',
} as const;

// The status line is derived from the three facts only — never an absolute claim.
export function killStatusCopy(result: KillResult): string {
  return killFactCopy.fenced + ' ' +
    (result.persisted ? killFactCopy.persistedYes : killFactCopy.persistedNo) + ' ' +
    (result.workstationAcked ? killFactCopy.ackedYes : killFactCopy.ackedNo);
}

// An unparseable 200 body is a failed, unconfirmed stop.
export const killUnconfirmedCopy = 'Arrêt non confirmé : la réponse du service est illisible. Réessaie.';

export const killConfirmCopy =
  'Arrête l’accès distant et pose le verrou d’arrêt sur le poste. ' +
  'Les processus locaux continuent de tourner sur ton poste.';
export const revokeKeyLabel = 'Révoquer définitivement la clé du poste (à utiliser si elle est compromise)';
