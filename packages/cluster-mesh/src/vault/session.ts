// CM-VAULT V0 session identity binding (design r3 sections 2.2-2.3, 4.1):
// the mandate holder is reused from the existing h2a mandate verifier
// (`verifyH2AMandateCarrier`); the session identity is authenticated evidence
// supplied by the trusted runtime, never a caller-supplied role label. A
// shared UID alone never establishes individual session ownership.
import type { VerifiedH2AMandateV1 } from '../runtime/h2a-mandate-verifier.js';

/** Authenticated session identity supplied by the trusted runtime. */
export interface VaultRuntimeSessionIdentity {
  readonly holderInstance: string;
  readonly workspaceId: string;
  readonly projectId: string;
  readonly sessionId: string;
  readonly incarnation: string;
}

export type VaultSessionBindingVerdict =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: 'SESSION_BINDING_MISMATCH' | 'SESSION_BINDING_INVALID' | 'MANDATE_EXPIRED'; readonly reason: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

/** Bind an already verified h2a mandate to the runtime session: holder,
 * workspace, project and a non-empty incarnation must all match exactly. */
export function verifyVaultSessionBinding(input: {
  readonly mandate: VerifiedH2AMandateV1;
  readonly session: VaultRuntimeSessionIdentity;
  readonly expected: { readonly workspaceId: string; readonly projectId: string };
  readonly now: string;
}): VaultSessionBindingVerdict {
  const { mandate, session, expected, now } = input;
  if (!isRecord(session) || !isRecord(mandate) ||
    !['holderInstance', 'workspaceId', 'projectId', 'sessionId', 'incarnation'].every((f) => isNonEmptyString(session[f])) ||
    !isNonEmptyString(expected.workspaceId) || !isNonEmptyString(expected.projectId)) {
    return { ok: false, code: 'SESSION_BINDING_INVALID', reason: 'runtime session identity is incomplete' };
  }
  if (mandate.expiresAt !== undefined && !(Date.parse(mandate.expiresAt) > Date.parse(now))) {
    return { ok: false, code: 'MANDATE_EXPIRED', reason: 'the mandate has expired' };
  }
  if (session.holderInstance !== mandate.instance) {
    return { ok: false, code: 'SESSION_BINDING_MISMATCH', reason: 'session holder differs from the mandate instance' };
  }
  if (session.workspaceId !== expected.workspaceId || session.projectId !== expected.projectId) {
    return { ok: false, code: 'SESSION_BINDING_MISMATCH', reason: 'session workspace or project differs from the expected scope' };
  }
  return { ok: true };
}
