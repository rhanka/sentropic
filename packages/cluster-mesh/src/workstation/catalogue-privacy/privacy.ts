import { randomBytes } from 'node:crypto';
import { sanitizeTrunkLabel } from '../../trunk/labels.js';
import type { TrunkCatalogueSourceRow } from '../../trunk/catalogue.js';
import type {
  ExclusionEntry,
  PrivacyFilterInput,
  PrivacyFilterResult,
  ShareAllowlistEntry,
  ShareTriple,
} from './types.js';

const SHARE_REVISION_RE = /^[A-Za-z0-9_-]{22}$/;
const ABS_PATH_RE = /(?:^|[\s"'`])(?:\/(?:Users|home|tmp|var|opt|srv|etc|workspace|mnt|private)[^\s"'`]*|[A-Za-z]:\\[^\s"'`]*)/gi;
const LOCAL_WS_PREFIX = 'ws:';

export function mintShareRevision(): string {
  return randomBytes(16).toString('base64url');
}

export function isValidShareRevision(value: unknown): value is string {
  return typeof value === 'string' && SHARE_REVISION_RE.test(value);
}

export function shareTripleMatches(entry: ShareTriple, candidate: ShareTriple): boolean {
  return (
    entry.sid === candidate.sid &&
    entry.hostGeneration === candidate.hostGeneration &&
    entry.incarnation === candidate.incarnation
  );
}

export function sanitizeWorkspaceWireLabel(raw: string): string {
  const withoutLocal = raw.startsWith(LOCAL_WS_PREFIX) ? 'workspace' : raw;
  const withoutPaths = withoutLocal.replace(ABS_PATH_RE, ' ').trim();
  const base = withoutPaths.length === 0 ? 'workspace' : withoutPaths.split(/[\\/]/).pop() ?? 'workspace';
  return sanitizeTrunkLabel(base);
}

export function normalizeWireWorkspaceId(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 64) return undefined;
  if (trimmed.startsWith(LOCAL_WS_PREFIX)) return undefined;
  if (trimmed.includes('/') || trimmed.includes('\\')) return undefined;
  if (!/^[\x20-\x21\x23-\x5B\x5D-\x7E]+$/.test(trimmed)) return undefined;
  return trimmed;
}

export function addShareAllowlistEntry(
  entries: readonly ShareAllowlistEntry[],
  triple: ShareTriple,
  opts: { readonly optedInAt: string; readonly workspaceId?: string; readonly shareRevision?: string },
): { readonly entries: ShareAllowlistEntry[]; readonly entry: ShareAllowlistEntry; readonly replaced: boolean } {
  const rev = opts.shareRevision ?? mintShareRevision();
  if (!isValidShareRevision(rev)) throw new Error('share-revision-invalid');
  const workspaceId = normalizeWireWorkspaceId(opts.workspaceId);
  const entry: ShareAllowlistEntry = {
    sid: triple.sid,
    hostGeneration: triple.hostGeneration,
    incarnation: triple.incarnation,
    optedInAt: opts.optedInAt,
    shareRevision: rev,
    ...(workspaceId ? { workspaceId } : {}),
  };
  const next = entries.filter((item) => item.sid !== triple.sid);
  const replaced = next.length !== entries.length;
  next.push(entry);
  return { entries: next, entry, replaced };
}

export function revokeShareEntry(
  entries: readonly ShareAllowlistEntry[],
  sid: string,
): { readonly entries: ShareAllowlistEntry[]; readonly removed: boolean } {
  const next = entries.filter((item) => item.sid !== sid);
  return { entries: next, removed: next.length !== entries.length };
}

export function isSessionExcluded(exclusions: readonly ExclusionEntry[], sid: string): boolean {
  return exclusions.some((entry) => entry.sid === sid);
}

/**
 * V9 private-by-default catalogue projection: unshared, excluded, or
 * non-serving sessions never reach the trunk wire. Local workspace IDs (`ws:`),
 * file paths, and repo paths are stripped before emission.
 */
export function filterCatalogueForWire(input: PrivacyFilterInput): PrivacyFilterResult {
  if (input.servingState.mode !== 'serving') {
    return {
      wireRows: [],
      suppressedUnshared: 0,
      suppressedExcluded: 0,
      suppressedNotServing: input.candidates.length,
    };
  }
  const excludedSids = new Set(input.exclusions.map((e) => e.sid));
  const wireRows: TrunkCatalogueSourceRow[] = [];
  let suppressedUnshared = 0;
  let suppressedExcluded = 0;

  for (const candidate of input.candidates) {
    if (excludedSids.has(candidate.sid)) {
      suppressedExcluded += 1;
      continue;
    }
    const grant = input.allowlist.find(
      (entry) => isValidShareRevision(entry.shareRevision) && shareTripleMatches(entry, candidate),
    );
    if (!grant) {
      suppressedUnshared += 1;
      continue;
    }
    const verifiedWorkspaceId = normalizeWireWorkspaceId(grant.workspaceId ?? candidate.workspaceId);
    const row: TrunkCatalogueSourceRow = {
      sid: candidate.sid,
      name: sanitizeTrunkLabel(candidate.name),
      workspaceLabel: sanitizeWorkspaceWireLabel(candidate.workspaceLabel),
      cliHost: candidate.cliHost,
      workStatus: candidate.workStatus,
      terminalHost: candidate.terminalHost,
      startedAt: candidate.startedAt,
      generation: candidate.hostGeneration,
      incarnation: candidate.incarnation,
      shareRevision: grant.shareRevision,
      ...(candidate.instanceId !== undefined ? { instanceId: candidate.instanceId } : {}),
      ...(candidate.instanceStatus !== undefined ? { instanceStatus: candidate.instanceStatus } : {}),
      ...(candidate.lastHeartbeat !== undefined ? { lastHeartbeat: candidate.lastHeartbeat } : {}),
      ...(candidate.operable !== undefined ? { operable: candidate.operable } : {}),
      ...(verifiedWorkspaceId !== undefined ? { workspaceId: verifiedWorkspaceId } : {}),
    };
    wireRows.push(row);
  }

  wireRows.sort((a, b) => (a.sid < b.sid ? -1 : a.sid > b.sid ? 1 : 0));
  return { wireRows, suppressedUnshared, suppressedExcluded, suppressedNotServing: 0 };
}
