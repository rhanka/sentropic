/**
 * Catalogue presence helpers layered on top of verbatim h2a
 * `remote-agent/types.ts` (moved to `./types.ts`). Shared wire constants and
 * types are re-exported directly from `./types.js` so there is a single source
 * of truth.
 */

export {
  CATALOGUE_DELTA_MAX_ENTRIES,
  CATALOGUE_ID_MAX_BYTES,
  CATALOGUE_LABEL_MAX_BYTES,
  CATALOGUE_LABEL_PREFIX_MAX_BYTES,
  CATALOGUE_MAX_ROWS,
  CATALOGUE_PART_MAX_ROWS,
  CATALOGUE_RECORD_MAX_BYTES,
  CATALOGUE_ROW_MAX_BYTES,
  CATALOGUE_SNAPSHOT_MAX_BYTES,
  CATALOGUE_SNAPSHOT_MAX_PARTS,
  canonicalTrunkJson,
  type CatalogueInstanceStatus,
  type CatalogueOperabilityReason,
  type CatalogueWireRow,
  type InventoryHostKind,
} from './types.js';
import type { CatalogueSessionRow as WireCatalogueSessionRow } from './types.js';

export const WORK_STATUSES = [
  'working',
  'blocked',
  'idle',
  'starting',
  'stopping',
  'unknown',
] as const;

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

/**
 * Extends verbatim h2a `CatalogueSessionRow` with Sentropic's optional
 * verified `workspaceId` field used by catalogue privacy projection.
 */
export interface CatalogueSessionRow extends WireCatalogueSessionRow {
  readonly workspaceId?: string;
}
