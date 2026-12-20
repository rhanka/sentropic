/**
 * Catalogue constants and session row types taken over from h2a's
 * `remote-agent/types.ts` so PR-H2 can delete `types.ts`, `trunk-contract.ts`,
 * and `wire-ids.ts` together.
 */

import { jcsCanonicalize } from '../../node-enrolment/wire.js';

export const CATALOGUE_MAX_ROWS = 512 as const;
export const CATALOGUE_ROW_MAX_BYTES = 480 as const;
export const CATALOGUE_SNAPSHOT_MAX_BYTES = 262144 as const;
export const CATALOGUE_LABEL_MAX_BYTES = 64 as const;
export const CATALOGUE_LABEL_PREFIX_MAX_BYTES = 61 as const;
export const CATALOGUE_ID_MAX_BYTES = 36 as const;
export const CATALOGUE_PART_MAX_ROWS = 16 as const;
export const CATALOGUE_SNAPSHOT_MAX_PARTS = 32 as const;
export const CATALOGUE_DELTA_MAX_ENTRIES = 16 as const;
export const CATALOGUE_RECORD_MAX_BYTES = 8192 as const;

export const WORK_STATUSES = [
  'working',
  'blocked',
  'idle',
  'starting',
  'stopping',
  'unknown',
] as const;

export type InventoryHostKind = 'native' | 'tmux' | 'unknown';
export type CatalogueInstanceStatus = 'live' | 'revoked';
export type CatalogueOperabilityReason =
  | 'excluded'
  | 'non-native'
  | 'revoked'
  | 'not-running'
  | 'missing-presence'
  | 'not-shared'
  | 'not-operable-tmux'
  | 'open-with-h2a-to-operate';

export interface CatalogueLaunchContext {
  readonly cwd?: string;
  readonly command?: string;
  readonly resumeCommand?: string;
  readonly tty?: string;
  readonly native?: { readonly id?: string; readonly socketPath?: string; readonly session?: string };
  readonly nativePty?: { readonly session?: string; readonly id?: string; readonly socketPath?: string };
  readonly tmux?: { readonly session?: string; readonly window?: string; readonly pane?: string };
  readonly [key: string]: unknown;
}

export interface CatalogueSessionWorkspace {
  readonly label?: string;
  readonly path?: string;
  readonly repo?: string;
  readonly cwd?: string;
  readonly repoRoot?: string;
  readonly [key: string]: unknown;
}

export interface CataloguePresenceSession {
  readonly sessionId: string;
  readonly name?: string;
  readonly host?: string;
  readonly instance?: string;
  readonly workStatus?: string;
  readonly startedAt?: string;
  readonly lastHeartbeat?: string;
  readonly heartbeatAt: string;
  readonly updatedAt?: string;
  readonly mirroredAt?: string;
  readonly state: string;
  readonly workspace?: CatalogueSessionWorkspace;
  readonly launchContext?: CatalogueLaunchContext;
  readonly [key: string]: unknown;
}

export interface CatalogueSessionRow {
  readonly sessionId: string;
  readonly instance?: string;
  readonly instanceId?: string;
  readonly instanceStatus?: CatalogueInstanceStatus;
  readonly host?: string;
  readonly name?: string;
  readonly workspaceLabel?: string;
  readonly startedAt?: string;
  readonly heartbeatAt?: string;
  readonly state: string;
  readonly workStatus?: string;
  readonly hostKind: InventoryHostKind;
  readonly operable: boolean;
  readonly excluded?: boolean;
  readonly operabilityReason?: CatalogueOperabilityReason;
  readonly generation?: string;
  readonly incarnation?: string;
  readonly shareRevision?: string;
  readonly workspaceId?: string;
}

export type CatalogueWireRow = Readonly<Record<string, unknown>>;

export function canonicalTrunkJson(value: unknown): string {
  return jcsCanonicalize(value);
}
