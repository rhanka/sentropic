// CM-VAULT V0 agent isolation qualification (design r3 section 2.3, r4
// section 4): under the default policy an agent must not inspect the human
// UI, vault memory or protected files, and privileged agent profiles are
// refused. Agent UIDs and sandboxing are provisioned by h2a and
// cluster-mesh; caller declarations alone never establish a boundary.

/** Effective isolation facts for one agent profile, as provisioned and
 * verified by h2a/cluster-mesh. */
export interface AgentIsolationEvidence {
  readonly provisionedBy: 'h2a-cluster-mesh';
  readonly dedicatedUid: boolean;
  readonly sharesUidWithHuman: boolean;
  readonly separateFromHumanBrowserProfile: boolean;
  readonly separateFromHumanDesktopSession: boolean;
  readonly canReadVaultStorage: boolean;
  readonly canInspectDaemonMemory: boolean;
  readonly hostAdminAccess: boolean;
  readonly privilegedProfile: boolean;
  readonly sessionBindingAuthenticated: boolean;
}

export type IsolationVerdict =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: 'PRIVILEGED_PROFILE_REFUSED' | 'ISOLATION_NOT_QUALIFIED' | 'ISOLATION_EVIDENCE_INVALID'; readonly reasons: readonly string[] };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const isBoolean = (value: unknown): value is boolean => typeof value === 'boolean';

const BOOLEAN_FIELDS = [
  'dedicatedUid', 'sharesUidWithHuman', 'separateFromHumanBrowserProfile',
  'separateFromHumanDesktopSession', 'canReadVaultStorage', 'canInspectDaemonMemory',
  'hostAdminAccess', 'privilegedProfile', 'sessionBindingAuthenticated',
] as const;

/** Fail-closed evaluation: missing or malformed evidence refuses, a
 * privileged profile is always refused, and every boundary property must
 * hold at once (r3 section 2.3 items 1-6). */
export function evaluateAgentIsolationProfile(evidence: unknown): IsolationVerdict {
  if (!isRecord(evidence) || !isNonEmptyString(evidence.provisionedBy) ||
    !BOOLEAN_FIELDS.every((field) => isBoolean(evidence[field]))) {
    return { ok: false, code: 'ISOLATION_EVIDENCE_INVALID', reasons: ['isolation evidence is missing or malformed'] };
  }
  if (evidence.privilegedProfile === true) {
    return { ok: false, code: 'PRIVILEGED_PROFILE_REFUSED', reasons: ['privileged agent profiles are refused'] };
  }
  const reasons: string[] = [];
  if (evidence.provisionedBy !== 'h2a-cluster-mesh') reasons.push('profile was not provisioned by h2a/cluster-mesh');
  if (evidence.dedicatedUid !== true) reasons.push('agent has no dedicated UID');
  if (evidence.sharesUidWithHuman === true) reasons.push('agent shares a UID with the human');
  if (evidence.separateFromHumanBrowserProfile !== true) reasons.push('agent is not isolated from the human browser profile');
  if (evidence.separateFromHumanDesktopSession !== true) reasons.push('agent is not isolated from the human desktop session');
  if (evidence.canReadVaultStorage === true) reasons.push('agent can read vault storage');
  if (evidence.canInspectDaemonMemory === true) reasons.push('agent can inspect daemon memory');
  if (evidence.hostAdminAccess === true) reasons.push('agent has host-administration access');
  if (evidence.sessionBindingAuthenticated !== true) reasons.push('session binding is not authenticated');
  return reasons.length > 0
    ? { ok: false, code: 'ISOLATION_NOT_QUALIFIED', reasons }
    : { ok: true };
}
