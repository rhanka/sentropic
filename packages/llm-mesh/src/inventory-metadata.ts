import { accountTransportProviderIds } from './auth.js';
import type { InventoryIssueV1, InventoryRowV1 } from './inventory.js';
import { providerIds } from './providers.js';

function parse(raw: string | null): unknown {
  try { return raw === null ? null : JSON.parse(raw); } catch { return undefined; }
}
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === 'string' && !!v.trim();
const instant = (v: unknown): v is string => text(v) && v.length === 24
  && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;

export function parseInventoryIndex(raw: string | null) {
  const values = parse(raw);
  if (!Array.isArray(values)) return { ids: null, code: raw === null ? 'index_missing' : 'index_invalid' } as const;
  const ids: string[] = values.filter(text);
  return { ids: [...new Set(ids)], code: ids.length === values.length ? null : 'index_invalid' } as const;
}

const states = ['active', 'cooldown', 'disabled', 'reauth_required', 'idle', 'exhausted'] as const;
type Context = { ownerScopes: readonly string[]; legacyCloudCodeOwner?: string;
  source: number; ordinal: number; observedAt: number };

// Only the caller supplies ordinals, advancing the row ordinal after a visible result.
export function classifyEnrollment(
  id: string, publicRaw: string | null, claimRaw: string | null, removedRaw: string | null, context: Context,
): InventoryRowV1 | Extract<InventoryIssueV1, { stage: 'record' }>['code'] | 'unbound_scope_present' | null {
  const pub = parse(publicRaw);
  const claim = parse(claimRaw);
  const removed = parse(removedRaw);
  const proof = (v: unknown) => object(v) && v.v === 1 && v.accountId === id && text(v.ownerScopeRef);
  if (removedRaw !== null && (!object(removed) || !proof(removed) || !instant(removed.removedAt)))
    return 'tombstone_invalid';
  if (claimRaw !== null && !proof(claim)) return 'owner_conflict';
  if (object(removed) && (!object(pub) || pub.removalBarrierRef !== removed.removedAt)) return null;
  if (!object(pub) || !object(pub.account) || !text(id) || pub.accountId !== id) return 'record_invalid';
  const account = pub.account;
  const embedded = account.ownerScopeRef;
  const claimed = object(claim) ? claim.ownerScopeRef : undefined;
  if (embedded !== undefined && (!text(embedded) || (claimed !== undefined && claimed !== embedded))) {
    return 'owner_conflict';
  }
  const transport = account.transportProviderId;
  if ((account.accountId !== undefined && account.accountId !== id)
    || !text(transport) || transport !== pub.providerId) return 'record_invalid';
  const owner = embedded ?? claimed ?? (transport === 'cloud-code' ? context.legacyCloudCodeOwner : undefined);
  if (!text(owner)) return transport === 'cloud-code' ? 'legacy_owner_ambiguous' : 'record_invalid';
  if (object(removed) && removed.ownerScopeRef !== owner) return 'owner_conflict';
  if (!context.ownerScopes.includes(owner)) return 'unbound_scope_present';

  const status = pub.status;
  const completed = account.enrollmentCompletedAt;
  if (!text(status) || (account.status !== undefined && account.status !== status)
    || !instant(pub.createdAt) || !instant(pub.updatedAt)
    || (completed !== undefined && !instant(completed))
    || (pub.removalBarrierRef !== undefined && !instant(pub.removalBarrierRef))) {
    return 'record_invalid';
  }
  if (['pending', 'removed', 'disconnected'].includes(status)) return null;
  const state = states.find(value => value === status) ?? 'unknown';
  if (state === 'unknown' && !completed) return 'record_invalid';
  const { source, ordinal, observedAt } = context;
  if (!Number.isInteger(observedAt) || Math.abs(observedAt) > 8_640_000_000_000_000
    || ![source, ordinal].every(n => Number.isSafeInteger(n) && n > 0)) {
    return 'record_invalid';
  }
  const sourceRef = `S${source}` as const;
  return {
    accountRef: `local:${sourceRef}:${ordinal}`, sourceRef, ephemeral: true, label: `${sourceRef}/${ordinal}`,
    providerId: accountTransportProviderIds.find(value => value === transport) ?? 'other',
    targetProviderId: providerIds.find(value => value === account.targetProviderId) ?? null,
    origins: [{ nodeRef: 'local', sourceRef, kind: 'local_mesh', method: 'unknown', observedAt }],
    enrolledAt: Date.parse(completed ?? pub.createdAt), updatedAt: Date.parse(pub.updatedAt),
    state, health: 'unknown', observedAt, cooldownUntil: null, rateLimitUntil: null, explicitRetryUntil: null,
    quotas: null, links: null, lastAttemptAt: null, lastUsedAt: null,
  };
}
