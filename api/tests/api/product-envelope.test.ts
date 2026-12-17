import { describe, expect, it } from 'vitest';

import {
  PRODUCT_API_VERSION,
  PRODUCT_HEADERS,
  PRODUCT_SCHEMA_VERSION,
  createProductEnvelope,
  productErrorResponse,
  unsupported501,
  probe200,
  unavailable503,
} from '../../src/services/product/envelope';
import {
  LIVE_FRESHNESS_DEGRADED_REASONS,
  LIVE_FRESHNESS_POLICY_VERSION,
  assertLiveFreshness,
  currentFreshness,
  freshnessStale,
  freshnessUnsupported,
} from '../../src/services/product/freshness';
const frozenNow = new Date('2026-12-18T12:00:00.000Z');

describe('sentropic.product/v1 envelope', () => {
  it('pins the version pair and the two required response headers', () => {
    expect(PRODUCT_API_VERSION).toBe('sentropic.product/v1');
    expect(PRODUCT_SCHEMA_VERSION).toBe(1);
    expect(PRODUCT_HEADERS).toEqual({
      'Cache-Control': 'no-store',
      'X-Sentropic-Api-Version': 'sentropic.product/v1',
    });
  });

  it('derives a per-response request id and an RFC 3339 UTC generatedAt', () => {
    const envelope = createProductEnvelope({ now: frozenNow });
    expect(envelope).toEqual({
      apiVersion: 'sentropic.product/v1',
      schemaVersion: 1,
      requestId: expect.stringMatching(/^req_[0-9a-f-]{36}$/u),
      generatedAt: '2026-12-18T12:00:00.000Z',
    });
    expect(createProductEnvelope({ now: frozenNow }).requestId).not.toBe(envelope.requestId);
    expect(createProductEnvelope({ requestId: 'req_fixed', now: frozenNow }).requestId)
      .toBe('req_fixed');
  });


  it('emits the closed error envelope', () => {
    const response = productErrorResponse({ status: 403, code: 'INSUFFICIENT_SCOPE',
      message: 'The token lacks product:read.', remediation: 'stp login', now: frozenNow });
    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({
      apiVersion: 'sentropic.product/v1',
      schemaVersion: 1,
      status: 'error',
      error: {
        code: 'INSUFFICIENT_SCOPE',
        message: 'The token lacks product:read.',
        retriable: false,
        remediation: 'stp login',
        details: null,
      },
    });
    expect(response.headers).toEqual(PRODUCT_HEADERS);
  });
});

describe('deterministic 501/200/503 unsupported matrix', () => {
  it('answers an unexecutable action with 501 UNSUPPORTED_CAPABILITY', () => {
    const response = unsupported501({ capability: 'memory.search', reason: 'memory_backend_unbacked',
      detail: 'MEMORY_HOST_KERNEL_ENABLED is not 1', plannedLot: 'CLI5-4',
      remediation: 'stp doctor', freshness: freshnessUnsupported('backend_unbacked'),
      now: frozenNow });
    expect(response.status).toBe(501);
    expect(response.body).toMatchObject({
      status: 'unsupported',
      unsupported: { code: 'UNSUPPORTED_CAPABILITY', capability: 'memory.search',
        reason: 'memory_backend_unbacked', detail: 'MEMORY_HOST_KERNEL_ENABLED is not 1',
        plannedLot: 'CLI5-4', remediation: 'stp doctor' },
      freshness: { state: 'unsupported', degradedReason: 'backend_unbacked' },
    });
    expect(response.headers).toEqual(PRODUCT_HEADERS);
  });

  it('answers a status probe with 200 instead of 501', () => {
    const response = probe200({ status: 'degraded', payload: { checks: [] },
      freshness: freshnessStale({ degradedReason: 'indexer_catching_up', lagMs: 5 }), now: frozenNow });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ status: 'degraded', checks: [],
      freshness: { state: 'stale', degradedReason: 'indexer_catching_up', lagMs: 5 } });
  });

  it('answers a transient outage with a retriable 503', () => {
    const response = unavailable503({ code: 'CLUSTER_DISCOVERY_UNCONFIGURED',
      message: 'Cluster discovery is not configured.', remediation: 'set SENTROPIC_CLUSTER_ID',
      now: frozenNow });
    expect(response.status).toBe(503);
    expect(response.body).toMatchObject({ status: 'error',
      error: { code: 'CLUSTER_DISCOVERY_UNCONFIGURED', retriable: true } });
  });
});

describe('LiveFreshnessV1', () => {
  it('closes the degraded-reason set and nulls it only for current', () => {
    expect([...LIVE_FRESHNESS_DEGRADED_REASONS]).toEqual([
      'backend_unbacked', 'gl6_storage_pending', 'gl9_reader_pending', 'indexer_catching_up',
      'missed_watch_event', 'missing_key', 'policy_withheld', 'unstable_capture',
      'workspace_not_declared', 'capability_disabled', 'remote_source_unavailable',
    ]);
    expect(LIVE_FRESHNESS_POLICY_VERSION).toBe('live-git-indexing/1');
    expect(currentFreshness({ generationId: 'gen:1234567890',
      headCommitSha: 'a'.repeat(40), indexedAt: '2026-12-18T11:59:58.000Z', lagMs: 2000,
      dirtyIncluded: false }).degradedReason).toBeNull();
    expect(freshnessUnsupported('backend_unbacked').degradedReason).toBe('backend_unbacked');
  });

  it('refuses a projection whose state and degradedReason disagree', () => {
    const current = currentFreshness({ generationId: 'gen:1234567890', headCommitSha: null,
      indexedAt: null, lagMs: null, dirtyIncluded: false });
    expect(() => assertLiveFreshness(current)).not.toThrow();
    expect(() => assertLiveFreshness({ ...current, degradedReason: 'missing_key' }))
      .toThrowError('degradedReason must be null iff state is current');
    expect(() => assertLiveFreshness({ ...current, state: 'stale' }))
      .toThrowError('degradedReason must be null iff state is current');
    expect(() => assertLiveFreshness({ ...current, generationId: 'generation-1' }))
      .toThrowError('generationId must match gen:NNNNNNNNNN');
    expect(() => assertLiveFreshness({ ...current, headCommitSha: 'abc' }))
      .toThrowError('headCommitSha must be 40-hex or 64-hex');
    expect(() => assertLiveFreshness({ ...current, policyVersion: 'live-git-indexing/2' as never }))
      .toThrowError('policyVersion must be live-git-indexing/1');
  });

  it('keeps the coverage axes open and their checkedAt RFC 3339 UTC', () => {
    const freshness = currentFreshness({ generationId: null, headCommitSha: null, indexedAt: null,
      lagMs: null, dirtyIncluded: false, coverage: [{ axis: 'typescript', state: 'current',
        checkedAt: '2026-12-18T12:00:00.000Z' }] });
    expect(assertLiveFreshness({ ...freshness, state: 'partial', policyVersion: null,
      degradedReason: 'gl6_storage_pending', coverage: [{ ...freshness.coverage[0]!,
        state: 'pending', language: 'ts', reason: 'updating' }] }).state).toBe('partial');
    expect(assertLiveFreshness(freshness).coverage).toEqual([{ axis: 'typescript',
      state: 'current', checkedAt: '2026-12-18T12:00:00.000Z' }]);
    expect(() => assertLiveFreshness({ ...freshness, coverage: [{ axis: 'typescript',
      state: 'current', checkedAt: '2026-12-18 12:00' }] }))
      .toThrowError('coverage[0].checkedAt must be RFC 3339 UTC');
  });
});
