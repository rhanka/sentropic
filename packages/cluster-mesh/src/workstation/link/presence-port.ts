/**
 * Minimal host-injected presence and launch-classification seam for
 * `catalogue-watch.ts`, `catalogue.ts`, and `exclusions.ts`.
 *
 * Avoids pulling h2a's 987-line `local-files/presence.ts` and 1,006-line
 * `mirror/sanitize.ts` into `@sentropic/cluster-mesh`; the host (e.g. h2a)
 * supplies its concrete reader/sanitizer when wiring PR-H2.
 *
 * Defense-in-depth note (Mistral non-blocking finding): `sanitizePresenceForMirror`
 * enforces an explicit allowlist field plan (only the 8 scalar/label fields in
 * `MIRROR_FIELD_PLAN` are copied; strings are trimmed, bounded, and stripped of
 * control characters; unknown fields are dropped) while downstream
 * `catalogue.ts` applies the verbatim label/scalar leak-pattern sanitizers.
 * Full parity with h2a's `mirror/sanitize.ts` remains host-side via
 * `registerPresenceReader` in PR-H2.
 */

import { screened } from '../conversation/masking.js';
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

/** Explicit allowlist field plan for the mirror boundary (no pass-through). */
export const MIRROR_FIELD_PLAN = Object.freeze({
  name: 128,
  workspaceLabel: 64,
  host: 64,
  workStatus: 32,
  startedAt: 64,
  lastHeartbeat: 64,
  heartbeatAt: 64,
  instance: 128,
} as const);

function cleanAllowlistedString(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  let cleaned = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) cleaned += value[i];
  }
  cleaned = cleaned.trim();
  if (!cleaned) return undefined;
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

// Check the original and any words joined by stripping controls before
// this adapter takes its own (earlier) cut of the display label.
function cleanLabel(value: unknown, limit: number) {
  if (typeof value !== 'string') return;
  const safe = screened(value);
  const label = cleanAllowlistedString(safe, safe.length);
  if (label) return cleanAllowlistedString(label === safe ? safe : screened(label), limit);
}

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
  const workspaceLabel = cleanLabel(
    session.workspace?.label,
    MIRROR_FIELD_PLAN.workspaceLabel,
  );
  const lastHeartbeat = cleanAllowlistedString(
    session.lastHeartbeat ?? session.heartbeatAt,
    MIRROR_FIELD_PLAN.lastHeartbeat,
  );
  const heartbeatAt = cleanAllowlistedString(
    session.heartbeatAt ?? session.lastHeartbeat,
    MIRROR_FIELD_PLAN.heartbeatAt,
  );
  return {
    name: cleanLabel(session.name, MIRROR_FIELD_PLAN.name),
    workspace: workspaceLabel ? { label: workspaceLabel } : undefined,
    host: cleanAllowlistedString(session.host, MIRROR_FIELD_PLAN.host),
    workStatus: cleanAllowlistedString(session.workStatus, MIRROR_FIELD_PLAN.workStatus),
    startedAt: cleanAllowlistedString(session.startedAt, MIRROR_FIELD_PLAN.startedAt),
    lastHeartbeat,
    heartbeatAt,
    instance: cleanAllowlistedString(session.instance, MIRROR_FIELD_PLAN.instance),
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
