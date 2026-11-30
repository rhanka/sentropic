import type { StpConnectorContext } from '../runtime.js';
import { H2A_CONTEXT_MANDATE_CLAIM, H2A_MANDATE_ROLES, isValidCursor, isValidDigest, isValidIdempotencyKey,
  isValidInstant, isValidOpaqueRef, utf8ByteLength } from './contracts.js';
import type { DelegationBindingV1, MemoryInvocationBindingV1, SessionContextBindingV1, VerifiedH2AMandateV1 } from './frozen-context.js';
import { canonicalMemoryJson } from './canonical-json.js';

export function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  return [Object.prototype, null].includes(Object.getPrototypeOf(value));
}
export function closed(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return isRecord(value) && Reflect.ownKeys(value).every(k => typeof k === 'string' && keys.includes(k));
}
export function validDelegation(value: DelegationBindingV1, now: string): boolean {
  return closed(value, ['delegator_principal_id', 'delegate_principal_id', 'delegation_receipt_digest', 'verified_by_host_resolver', 'expires_at']) &&
    isValidOpaqueRef(value.delegator_principal_id) && isValidOpaqueRef(value.delegate_principal_id) &&
    isValidDigest(value.delegation_receipt_digest) && value.verified_by_host_resolver === true &&
    isValidInstant(value.expires_at) && isValidInstant(now) && Date.parse(now) < Date.parse(value.expires_at);
}
const REF_FIELDS = ['issuer', 'sub', 'tid', 'principal_namespace', 'principal_id', 'tenant_id', 'agent_id',
  'mcp_client_id', 'logical_session_ref', 'transport_attachment_ref', 'connector_instance_ref', 'store_id',
  'scope_ref', 'purpose_ref', 'audit_id', 'correlation_ref', 'cancellation_ref'] as const;
const KEYS = [...REF_FIELDS, 'claims', 'claims_provenance_receipt', 'tenant_membership_receipt',
  'tenant_resolution_source', 'workspace_id', 'connection_proof_digest', 'publisher_id', 'provider_id',
  'connector_id', 'selected_source_id', 'active_generation', 'policy_epoch', 'deadline_at', 'issued_at',
  'channel_binding', 'transport_scopes', 'idempotency_key', 'elicitation_ref', 'delegation',
  'neutral_credential', 'neutral_context_ref'];
const V2_KEYS = [...KEYS, 'h2a_mandate', 'session_binding'];
const SESSION_REFS = ['tenant_id', 'workspace_id', 'derived_worktree_id', 'session_pseudo_id'] as const;
const OPTIONAL_SESSION_REFS = ['role_ref', 'reader_model_ref'] as const;
const SESSION_DIGESTS = ['mandate_digest', 'content_policy_digest'] as const;
const READER_FLAGS = ['reader_is_local', 'reader_content_authorized'] as const;
const SESSION_KEYS = [...SESSION_REFS, ...OPTIONAL_SESSION_REFS, ...SESSION_DIGESTS, ...READER_FLAGS];

function validatedSessionBinding(binding: MemoryInvocationBindingV1): SessionContextBindingV1 | undefined {
  const value = binding.session_binding;
  if (!closed(value, SESSION_KEYS)) return undefined;
  const fields = Object.values(Object.getOwnPropertyDescriptors(value));
  if (!fields.every(field => field.enumerable && Object.hasOwn(field, 'value'))) return undefined;
  const session = { ...value };
  if (session.tenant_id !== binding.tenant_id ||
      (binding.workspace_id !== undefined && session.workspace_id !== binding.workspace_id)) return undefined;
  if (!SESSION_REFS.every(key => Object.hasOwn(session, key) && isValidOpaqueRef(session[key])) ||
      !READER_FLAGS.every(key => Object.hasOwn(session, key) && typeof session[key] === 'boolean') ||
      !OPTIONAL_SESSION_REFS.every(key => !Object.hasOwn(session, key) || isValidOpaqueRef(session[key])) ||
      !SESSION_DIGESTS.every(key => !Object.hasOwn(session, key) || isValidDigest(session[key]))) return undefined;
  return session;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function validSignatureRecord(value: unknown): boolean {
  return closed(value, ['by', 'alg', 'value']) && nonEmptyString(value.by) &&
    value.alg === 'ed25519' && nonEmptyString(value.value);
}

function validMandateBase(mandate: VerifiedH2AMandateV1, binding: MemoryInvocationBindingV1, now: string): boolean {
  return closed(mandate, ['mandateId', 'instance', 'role', 'scope', 'rights', 'expiresAt', 'envelopeDigest', 'signatures']) &&
    nonEmptyString(mandate.mandateId) && (mandate.instance === binding.agent_id || mandate.instance === binding.connector_instance_ref) &&
    H2A_MANDATE_ROLES.some(role => role === mandate.role) && mandate.scope === binding.scope_ref && isValidDigest(mandate.envelopeDigest) &&
    Array.isArray(mandate.rights) && mandate.rights.length > 0 && Array.from(mandate.rights).every(nonEmptyString) &&
    (mandate.expiresAt === undefined || (typeof mandate.expiresAt === 'string' && Date.parse(mandate.expiresAt) > Date.parse(now))) &&
    Array.isArray(mandate.signatures) && mandate.signatures.length > 0 && Array.from(mandate.signatures).every(validSignatureRecord);
}

function validMandateForClaim(
  mandate: VerifiedH2AMandateV1, binding: MemoryInvocationBindingV1, now: string, hasContextClaim: boolean,
): boolean {
  return validMandateBase(mandate, binding, now) && mandate.rights.includes('memory:context:assemble') === hasContextClaim;
}

function copyMandate(m: VerifiedH2AMandateV1): VerifiedH2AMandateV1 {
  return {
    mandateId: m.mandateId, instance: m.instance, role: m.role, scope: m.scope, rights: [...m.rights],
    ...(m.expiresAt === undefined ? {} : { expiresAt: m.expiresAt }), envelopeDigest: m.envelopeDigest,
    signatures: Array.from(m.signatures, ({ by, alg, value }) => ({ by, alg, value })),
  };
}

/** Only a verified context-assembly mandate is included in the projection. */
export function projectVerifiedMandate(
  ctx: StpConnectorContext, binding: MemoryInvocationBindingV1, now: string,
): VerifiedH2AMandateV1 | undefined {
  const bound = binding.h2a_mandate;
  const host = ctx.h2aMandate;
  const claimed = Object.hasOwn(ctx.principal.claims, H2A_CONTEXT_MANDATE_CLAIM);
  if (claimed !== binding.claims.includes(H2A_CONTEXT_MANDATE_CLAIM) || claimed !== (bound !== undefined)) {
    throw new Error('host mandate claim or binding mismatch');
  }
  if (host !== undefined && !validMandateForClaim(host, binding, now, claimed)) {
    throw new Error('invalid host mandate for its context claim');
  }
  if (bound === undefined) return undefined;
  const mandate = copyMandate(bound);
  if (host === undefined || canonicalMemoryJson(copyMandate(host)) !== canonicalMemoryJson(mandate)) {
    throw new Error('host mandate differs from the verified binding');
  }
  return mandate;
}

/** Validate the closed A03 record against independently supplied current host state. */
export function validateBinding(value: unknown, generation: string, epoch: string, now: string, v2 = false):
    { failures: string[]; sessionBinding?: SessionContextBindingV1 } {
  if (!closed(value, v2 ? V2_KEYS : KEYS)) return { failures: ['binding: expected closed host record'] };
  const b = value as unknown as MemoryInvocationBindingV1;
  const failures: string[] = [];
  let sessionBinding: SessionContextBindingV1 | undefined;
  if (Object.hasOwn(b, 'session_binding')) {
    sessionBinding = validatedSessionBinding(b);
    if (sessionBinding === undefined) failures.push('binding.session_binding: invalid session binding');
  }
  for (const key of REF_FIELDS) if (!isValidOpaqueRef(b[key])) failures.push(`binding.${key}: invalid reference`);
  for (const key of ['claims_provenance_receipt', 'tenant_membership_receipt', 'connection_proof_digest'] as const) {
    if (!isValidDigest(b[key])) failures.push(`binding.${key}: invalid receipt`);
  }
  if (!Array.isArray(b.claims) || !b.claims.includes('sub') || !b.claims.includes('tid') ||
      !Array.from(b.claims).every(isValidOpaqueRef) || new Set(b.claims).size !== b.claims.length) failures.push('binding.claims: verified sub/tid required');
  if (v2 && Array.isArray(b.claims) && (b.claims.includes(H2A_CONTEXT_MANDATE_CLAIM) !== (b.h2a_mandate !== undefined) ||
      (b.h2a_mandate !== undefined && !validMandateForClaim(b.h2a_mandate, b, now, true)))) failures.push('binding.h2a_mandate: invalid claim or mandate');
  if (b.tenant_resolution_source !== 'authoritative_membership' || b.tenant_id !== b.tid) failures.push('binding.tenant: authoritative membership required');
  if (b.workspace_id !== undefined && !isValidOpaqueRef(b.workspace_id)) failures.push('binding.workspace_id: invalid');
  if (b.publisher_id !== 'sentropic.engram.memory' || b.provider_id !== 'sentropic.engram.memory' ||
      b.connector_id !== 'engram-memory' || b.selected_source_id !== 'mcp:engram-memory') failures.push('binding.routing: invalid');
  if (!isValidCursor(generation) || !isValidCursor(b.active_generation) || b.active_generation !== generation) failures.push('binding.active_generation: stale');
  if (!isValidCursor(epoch) || !isValidCursor(b.policy_epoch) || b.policy_epoch !== epoch) failures.push('binding.policy_epoch: stale');
  if (typeof b.neutral_credential !== 'string' || b.neutral_credential.trim().length === 0 ||
      utf8ByteLength(b.neutral_credential) > 4096) failures.push('binding.neutral_credential: invalid');
  if (b.neutral_context_ref !== undefined && !isValidOpaqueRef(b.neutral_context_ref)) failures.push('binding.neutral_context_ref: invalid');
  if (b.idempotency_key !== undefined && !isValidIdempotencyKey(b.idempotency_key)) failures.push('binding.idempotency_key: invalid');
  if (b.elicitation_ref !== undefined && !isValidOpaqueRef(b.elicitation_ref)) failures.push('binding.elicitation_ref: invalid');
  if (!['in_process_verified', 'stdio_host_managed_verified', 'http_mcp_auth_dpop_verified', 'http_mcp_auth_bearer_verified'].includes(b.channel_binding) ||
      !Array.isArray(b.transport_scopes) || !b.transport_scopes.includes('mcp:tools:invoke') ||
      b.transport_scopes.some(s => !['mcp:discover', 'mcp:tools:invoke'].includes(s)) ||
      new Set(b.transport_scopes).size !== b.transport_scopes.length) failures.push('binding.channel: verified invocation channel required');
  if (![now, b.issued_at, b.deadline_at].every(isValidInstant) || Date.parse(now) < Date.parse(b.issued_at) ||
      Date.parse(now) >= Date.parse(b.deadline_at) || Date.parse(b.deadline_at) - Date.parse(b.issued_at) > 30000) failures.push('binding.lifecycle: invalid interval');
  if (b.delegation !== undefined && (!validDelegation(b.delegation, now) || b.delegation.delegate_principal_id !== b.principal_id)) failures.push('binding.delegation: invalid');
  if (b.audit_id === 'audit_mcp_l0_default') failures.push('binding.audit_id: synthetic');
  return { failures, sessionBinding };
}
