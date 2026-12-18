import type { AccountTransportProviderId } from './auth.js';
import type { ProviderId } from './providers.js';

export const ACCOUNT_INVENTORY_VERSION = 1;
export const inventoryCodes = Object.freeze({
  discovery: ['unsupported_platform', 'manifest_incomplete', 'manifest_invalid', 'manifest_untrusted',
    'unbound_scope_present', 'binding_conflict', 'source_unbound'],
  store: ['store_missing', 'store_unreadable', 'key_reference_missing', 'key_unavailable', 'index_missing', 'index_invalid'],
  record: ['record_invalid', 'owner_conflict', 'legacy_owner_ambiguous', 'tombstone_invalid', 'revision_changed'],
  collection: ['incomplete', 'cancelled'],
  service: ['denied', 'service_unavailable', 'invalid_snapshot'],
} as const);
Object.values(inventoryCodes).forEach(Object.freeze);
type Codes = typeof inventoryCodes;
type SourceRef = `S${number}`;
type Local = { nodeRef: 'local'; sourceRef: SourceRef; kind: 'local_mesh' };
export type InventoryIssueV1 = {
  [K in keyof Codes]: { [C in Codes[K][number]]: {
    stage: K; code: C; sourceRef: SourceRef | null; observedAt: number;
    retryable: C extends 'store_unreadable' | 'revision_changed' ? boolean : false;
  } }[Codes[K][number]]
}[keyof Codes];

export interface InventoryRowV1 {
  accountRef: `local:${SourceRef}:${number}`; sourceRef: SourceRef; ephemeral: true;
  providerId: AccountTransportProviderId | 'other'; targetProviderId: ProviderId | null; label: `${SourceRef}/${number}`;
  origins: [Local & { method: 'unknown'; observedAt: number }];
  enrolledAt: number | null; updatedAt: number | null; observedAt: number;
  state: 'active' | 'cooldown' | 'disabled' | 'reauth_required' | 'idle' | 'exhausted' | 'unknown';
  health: 'unknown'; cooldownUntil: null; rateLimitUntil: null; explicitRetryUntil: null;
  quotas: null; links: null; lastAttemptAt: null; lastUsedAt: null;
}

export interface AccountInventoryV1 {
  version: 1; scope: 'local'; observedAt: number; completeness: 'complete' | 'partial' | 'unavailable';
  coverage: { basis: 'implicit' | 'isolated' | 'configured'; reconciled: boolean;
    expected: number; answered: number; affected: number; current: number; stale: 0 };
  sources: (Local & { name: SourceRef; observedAt: number | null;
    state: 'ok' | 'empty' | 'partial' | 'unreadable' | 'unsupported' | 'unbound' })[];
  issues: InventoryIssueV1[]; rows: InventoryRowV1[]; staleRows: []; continuation: null;
}
