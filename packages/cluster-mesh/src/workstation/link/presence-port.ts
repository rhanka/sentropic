/**
 * Minimal host-injected presence and launch-classification seam for
 * `catalogue-watch.ts`, `catalogue.ts`, and `exclusions.ts`.
 *
 * Avoids pulling h2a's 987-line `local-files/presence.ts` and 1,006-line
 * `mirror/sanitize.ts` into `@sentropic/cluster-mesh`; the host (e.g. h2a)
 * supplies its concrete reader/sanitizer when wiring PR-H2.
 */

import type {
  CatalogueLaunchContext,
  CataloguePresenceSession,
  InventoryHostKind,
} from './catalogue-types.js';

export interface PresenceReadOptions {
  readonly includeExpired?: boolean;
  readonly sweep?: boolean;
  readonly now?: number;
  readonly bootId?: string | null;
  readonly bootTimeMs?: number | null;
}

export interface PresenceReadResult {
  readonly sessions: readonly CataloguePresenceSession[];
}

export type PresenceReader = (root: string, options?: PresenceReadOptions) => PresenceReadResult;

export interface MirroredPresenceSummary {
  readonly name?: string;
  readonly workspace?: { readonly label?: string };
  readonly host?: string;
  readonly workStatus?: string;
  readonly startedAt?: string;
  readonly lastHeartbeat?: string;
  readonly heartbeatAt?: string;
  readonly instance?: string;
}

export type PresenceSanitizer = (session: CataloguePresenceSession) => MirroredPresenceSummary;

let defaultReader: PresenceReader = () => ({ sessions: [] });

export function registerPresenceReader(reader: PresenceReader): void {
  defaultReader = reader;
}

export function listPresenceWithDiagnostics(
  root: string,
  options?: PresenceReadOptions,
): PresenceReadResult {
  return defaultReader(root, options);
}

export function sanitizePresenceForMirror(
  session: CataloguePresenceSession,
): MirroredPresenceSummary {
  return {
    name: typeof session.name === 'string' ? session.name : undefined,
    workspace:
      typeof session.workspace?.label === 'string'
        ? { label: session.workspace.label }
        : undefined,
    host: typeof session.host === 'string' ? session.host : undefined,
    workStatus: typeof session.workStatus === 'string' ? session.workStatus : undefined,
    startedAt: session.startedAt,
    lastHeartbeat: session.lastHeartbeat ?? session.heartbeatAt,
    heartbeatAt: session.heartbeatAt ?? session.lastHeartbeat,
    instance: typeof session.instance === 'string' ? session.instance : undefined,
  };
}

export function classifyLaunchHost(
  launchContext: CatalogueLaunchContext | undefined,
): InventoryHostKind {
  if (!launchContext || typeof launchContext !== 'object') return 'unknown';
  if (
    launchContext.native &&
    typeof launchContext.native.id === 'string' &&
    launchContext.native.id.length > 0
  ) {
    return 'native';
  }
  if (
    launchContext.tmux &&
    typeof launchContext.tmux.session === 'string' &&
    launchContext.tmux.session.length > 0 &&
    typeof launchContext.tmux.pane === 'string' &&
    launchContext.tmux.pane.length > 0
  ) {
    return 'tmux';
  }
  return 'unknown';
}
