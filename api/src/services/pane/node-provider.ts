export interface RawOwner {
  readonly iss: string;
  readonly sub: string;
}

export interface RawMember {
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly home: boolean;
  readonly status: 'active' | 'inactive';
}

export interface RawManager {
  readonly tenantId: string;
  readonly agentRef: string;
  readonly roleRef: string;
  readonly assignmentRef: string;
  readonly targetWorkspaceId: string | null;
  readonly pinned: boolean;
}

/**
 * Pinned r4 exchange record (`urn:sentropic:portfolio-config:v1.2`, wire
 * `schemaVersion: 1`). The display projection keeps the legacy `title` key,
 * but it is derived from `name` and never read from the wire.
 */
export interface RawPortfolio {
  readonly schemaVersion: number;
  readonly id: string;
  readonly name: string;
  readonly owner: RawOwner;
  readonly nodeId: string;
  readonly revision: string;
  readonly members: readonly RawMember[];
  readonly managers: readonly RawManager[];
  readonly open: boolean;
  readonly permanent: boolean;
  readonly order: number;
}

export interface PaneRoleDirectory {
  declaredConductor(workspaceId: string): string | null;
  registryRole(agentRef: string): string | null;
  roleLabel?(roleRef: string): string | null;
}

export interface DecodedManager extends RawManager {
  readonly roleLabel: string;
}

export interface DecodedPortfolio {
  readonly id: string;
  readonly title: string;
  readonly order: number;
  readonly open: boolean;
  readonly permanent: boolean;
  readonly members: RawMember[];
  readonly managers: DecodedManager[];
}

export interface QuarantineEntry {
  readonly index: number;
  readonly reason: string;
}

export interface RawNodeRecord {
  readonly nodeId: string;
  readonly tenantId: string;
  readonly revision: string;
  readonly portfolios: readonly unknown[];
}

export interface DecodedNode {
  readonly headers: Array<{ readonly id: string; readonly title: string; readonly open: boolean }>;
  readonly portfolios: DecodedPortfolio[];
  readonly quarantined: QuarantineEntry[];
}

export const ULID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

/** Strip only an initial `P0 · ` through `P5 · ` for display; key by the ULID. */
export const stripLegacyPrefix = (name: string): string => name.replace(/^P[0-5] · /, '');

const memberKey = (tenantId: string, workspaceId: string): string => `${tenantId}\n${workspaceId}`;

const resolveRoleLabel = (manager: RawManager, roles: PaneRoleDirectory): string => {
  if (manager.targetWorkspaceId && roles.declaredConductor(manager.targetWorkspaceId) === manager.agentRef) {
    return 'conductor';
  }
  const labeled = roles.roleLabel?.(manager.roleRef);
  if (labeled) return labeled;
  return roles.registryRole(manager.agentRef) ?? 'agent';
};

const isRef = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && /^\S+$/.test(value);

/** The pinned record shape. Anything else is quarantined, never trusted. */
const isPinnedPortfolio = (value: unknown): value is RawPortfolio => {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  if (record['schemaVersion'] !== 1) return false;
  if (typeof record['id'] !== 'string' || !ULID_PATTERN.test(record['id'])) return false;
  if (typeof record['name'] !== 'string' || record['name'].length === 0) return false;
  if (typeof record['nodeId'] !== 'string' || record['nodeId'].length === 0) return false;
  if (typeof record['revision'] !== 'string' || record['revision'].length === 0) return false;
  const owner = record['owner'] as Record<string, unknown> | null;
  if (typeof owner !== 'object' || owner === null || !isRef(owner['iss']) || !isRef(owner['sub'])) return false;
  if (!Array.isArray(record['members']) || !Array.isArray(record['managers'])) return false;
  if (typeof record['open'] !== 'boolean' || typeof record['permanent'] !== 'boolean') return false;
  if (typeof record['order'] !== 'number' || !Number.isInteger(record['order']) || record['order'] < 0) return false;
  if (record['permanent'] === true && record['open'] !== true) return false;
  return true;
};

export const decodeNodeRecord = (
  record: RawNodeRecord,
  ports: { readonly roles: PaneRoleDirectory; readonly revokedRefs: ReadonlySet<string> | null },
): DecodedNode => {
  const quarantined: QuarantineEntry[] = [];
  const seenIds = new Set<string>();
  const candidates: RawPortfolio[] = [];
  record.portfolios.forEach((entry, index) => {
    if (typeof entry === 'object' && entry !== null
      && typeof (entry as Record<string, unknown>)['schemaVersion'] === 'number'
      && (entry as Record<string, unknown>)['schemaVersion'] !== 1) {
      quarantined.push({ index, reason: 'unsupported-schema' });
      return;
    }
    if (!isPinnedPortfolio(entry)) {
      quarantined.push({
        index,
        reason: typeof entry === 'object' && entry !== null
          && typeof (entry as Record<string, unknown>)['id'] === 'string'
          && !ULID_PATTERN.test((entry as Record<string, unknown>)['id'] as string)
          ? 'invalid-id'
          : 'invalid-record',
      });
      return;
    }
    if (seenIds.has(entry.id)) {
      quarantined.push({ index, reason: 'duplicate-id' });
      return;
    }
    seenIds.add(entry.id);
    candidates.push(entry);
  });

  // Cross-record rule: exactly one home per filed workspace. The first home
  // in input order wins; later homes are demoted to secondary links. Homes
  // declared by quarantined portfolios never legitimize members: only
  // validated candidates participate.
  const homeWorkspaces = new Set<string>();
  const demotedHomes = new Set<string>();
  const candidateIndex = new Map<RawPortfolio, number>();
  record.portfolios.forEach((entry, index) => {
    if (typeof entry === 'object' && entry !== null && isPinnedPortfolio(entry)) candidateIndex.set(entry, index);
  });
  for (const portfolio of candidates) {
    const index = candidateIndex.get(portfolio) ?? -1;
    for (const member of portfolio.members) {
      if (member.home !== true) continue;
      const key = memberKey(member.tenantId, member.workspaceId);
      if (homeWorkspaces.has(key)) {
        demotedHomes.add(`${index}\n${key}`);
        quarantined.push({ index, reason: 'duplicate-home' });
      } else {
        homeWorkspaces.add(key);
      }
    }
  }

  // Cross-record rule: at most one recognized permanent. Input order decides.
  let permanentSeen = false;
  const demotedPermanent = new Set<number>();
  for (const portfolio of candidates) {
    if (portfolio.permanent !== true) continue;
    if (permanentSeen) {
      demotedPermanent.add(candidateIndex.get(portfolio) ?? -1);
      quarantined.push({ index: candidateIndex.get(portfolio) ?? -1, reason: 'duplicate-permanent' });
    } else {
      permanentSeen = true;
    }
  }

  // Cross-record rule: secondary links must agree with the home status.
  const homeStatus = new Map<string, string>();
  for (const portfolio of candidates) {
    for (const member of portfolio.members) {
      if (member.home !== true) continue;
      const key = memberKey(member.tenantId, member.workspaceId);
      if (!homeStatus.has(key)) homeStatus.set(key, member.status);
    }
  }

  // Fail closed: unknown revocation evidence drops every manager binding.
  const revoked = ports.revokedRefs;
  const seenPlacements = new Set<string>();
  const portfolios: DecodedPortfolio[] = [];
  for (const portfolio of candidates) {
    const index = candidateIndex.get(portfolio) ?? -1;
    const seenMembers = new Set<string>();
    const members: RawMember[] = [];
    for (const member of portfolio.members) {
      const key = memberKey(member.tenantId, member.workspaceId);
      if (seenMembers.has(key)) {
        quarantined.push({ index, reason: 'duplicate-member' });
        continue;
      }
      seenMembers.add(key);
      const home = member.home === true && !demotedHomes.has(`${index}\n${key}`);
      if (!homeWorkspaces.has(key)) {
        quarantined.push({ index, reason: 'orphan-member' });
        continue;
      }
      if (!home && member.status !== homeStatus.get(key)) {
        quarantined.push({ index, reason: 'status-conflict' });
        continue;
      }
      members.push({ tenantId: member.tenantId, workspaceId: member.workspaceId, home, status: member.status });
    }
    const managers: DecodedManager[] = [];
    if (revoked) {
      for (const manager of portfolio.managers) {
        if (revoked.has(manager.assignmentRef)) continue;
        if (manager.targetWorkspaceId
          && !homeWorkspaces.has(memberKey(manager.tenantId, manager.targetWorkspaceId))) continue;
        const placement = `${manager.assignmentRef}\n${manager.targetWorkspaceId ?? ''}`;
        if (seenPlacements.has(placement)) {
          quarantined.push({ index, reason: 'duplicate-placement' });
          continue;
        }
        seenPlacements.add(placement);
        managers.push({ ...manager, roleLabel: resolveRoleLabel(manager, ports.roles) });
      }
    }
    portfolios.push({
      id: portfolio.id,
      title: stripLegacyPrefix(portfolio.name),
      order: portfolio.order,
      open: portfolio.open,
      permanent: demotedPermanent.has(index) ? false : portfolio.permanent,
      members,
      managers,
    });
  }
  const ordered = [...portfolios].sort((a, b) =>
    Number(b.permanent) - Number(a.permanent) || a.order - b.order || (a.id < b.id ? -1 : 1));
  return {
    headers: ordered.map(({ id, title, open }) => ({ id, title, open })),
    portfolios: ordered,
    quarantined,
  };
};
