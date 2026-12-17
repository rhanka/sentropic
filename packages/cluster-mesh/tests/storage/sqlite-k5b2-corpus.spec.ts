// Row 16 (S2g) — Complete amended K5b-2 corpus executed against durable SQLite
// (`createSqliteKernel` + `SqliteGenerationBackend`, SPEC_L3A v4.2 §§8.3, 12.2, 15, 16.1).
// Covers all 24 K5b-2 corpus cases (GL1 named RED, E0-1..E0-7, R6-N02/N04/N05/N06/N07/N08/N11,
// SF-2, Q1-A, B8, B9 a..m, B10, B11, CTD-1, M8, and Astra #1224 Findings 1..8) on real SQLite.

import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createInMemoryPrivateKeyProvider, createSqliteKernel, type SqliteKernel } from '../../src/storage/sqlite/index.js';
import type { SqliteGenerationBackendOptions } from '../../src/storage/sqlite/generations.js';
import type { ScopedRuntime } from '../../src/storage/scope-runtime.js';
import { backendScopeKey } from '../../src/storage/backend.js';
import {
  DEFAULT_REBASE_BACKEND_MAXIMA,
  type GenerationCompositionOptions,
  type GenerationsPort,
  type LeasedSnapshotsV1Port,
  type QualifiedAuthorityCommitContext,
  type WriterFence,
} from '../../src/storage/contracts.js';
import { generationDescriptorDigest, type GenerationDescriptorConfig } from '../../src/storage/descriptor.js';
import {
  isStorageDeniedReason,
  isStorageError,
  StorageDeniedError,
} from '../../src/storage/errors.js';
import {
  CONSUMER_CLAIM_REQUIREMENTS,
  CONSUMER_REQUIREMENTS,
  GENERATION_FAMILY_CATALOGUE,
  PROFILE_IDS,
  satisfiesClaimRequirements,
  type GenerationFamilyClaim,
} from '../../src/storage/profiles.js';
import { expectCode } from './atomic-corpus.js';
import { grantFor } from './authority-corpus.js';
import {
  beginCapturesBaseCase,
  expectReason,
  leasedPinCase,
  sealPublishAtomicCase,
  staleBaseRaceCase,
  type GenerationFixture,
  type GenerationHandleShape,
  type GenerationTarget,
} from './generation-corpus.js';

const CLAIM_GEN = GENERATION_FAMILY_CATALOGUE.find((c) => c.profile === 'generations-v1')!;
const CLAIM_V1 = GENERATION_FAMILY_CATALOGUE.find((c) => c.profile === 'leased-snapshots-v1')!;
const CLAIM_V2 = GENERATION_FAMILY_CATALOGUE.find((c) => c.profile === 'leased-snapshots-v2')!;

const expectDeniedNoReason = async (operation: () => unknown, message: string): Promise<void> => {
  try {
    await operation();
  } catch (error) {
    assert.ok(isStorageError(error), `${message}: expected storage error, got ${String(error)}`);
    assert.equal(error.code, 'denied', message);
    assert.equal((error as { readonly reason?: unknown }).reason, undefined, `${message}: reason must be undefined`);
    return;
  }
  assert.fail(`${message}: expected denied with undefined reason, but succeeded`);
};

const expectSyncCode = (operation: () => unknown, code: string, message: string): void => {
  try {
    operation();
  } catch (error) {
    assert.ok(isStorageError(error), `${message}: expected storage error, got ${String(error)}`);
    assert.equal(error.code, code, message);
    return;
  }
  assert.fail(`${message}: expected synchronous ${code}`);
};

const makeGrant = (overrides: Parameters<typeof grantFor>[0] = {}) =>
  grantFor({
    token: `tok-${Math.random().toString(36).slice(2)}`,
    moduleId: 'engram-live',
    operations: ['read', 'write', 'publish', 'maintain'],
    ...overrides,
  });

const sealAllPort = async (g: GenerationsPort, handle: GenerationHandleShape, fence?: WriterFence): Promise<number> => {
  const creds = fence ? { fence } : undefined;
  for (let steps = 1; steps <= 64; steps++) {
    if ((await g.sealStep(handle, 1, creds)).state === 'sealed') return steps;
  }
  return assert.fail('sealing did not converge');
};

const cmpCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const canonicalJcs = (value: unknown): string => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJcs(v)).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort(cmpCodeUnit)
    .map((k) => `${JSON.stringify(k)}:${canonicalJcs(obj[k])}`)
    .join(',')}}`;
};

interface OpenedCleanup {
  kernel: SqliteKernel;
  dir: string;
}

const opened: OpenedCleanup[] = [];

afterEach(() => {
  while (opened.length > 0) {
    const entry = opened.pop()!;
    try {
      entry.kernel.close();
    } catch {
      /* already closed */
    }
    rmSync(entry.dir, { recursive: true, force: true });
  }
});

interface TamperDraft {
  records: Record<string, string | null>;
  projections: Record<string, string | null>;
  memberships: Record<string, boolean>;
  relationships: Record<string, { kind: 'add' | 'remove'; relation: string; from: string; to: string }>;
}

const createSqliteIndexedFixture = (opts: {
  backendOptions?: SqliteGenerationBackendOptions;
  generation?: GenerationCompositionOptions;
  moduleId?: string;
  incarnation?: string;
  path?: string;
  startIso?: string;
  separateBackendClock?: boolean;
  durableLifecycle?: boolean;
  authority?: Parameters<typeof createSqliteKernel>[0]['authority'];
} = {}) => {
  const dir = opts.path ? '' : mkdtempSync(join(tmpdir(), 'cm-sqlite-k5b2-'));
  const dbPath = opts.path ?? join(dir, 'k5b2.db');
  let kernelNow = Date.parse(opts.startIso ?? '2026-12-10T00:00:00.000Z');
  let backendNow = kernelNow;
  const tokenSecret = opts.backendOptions?.tokenSecret ?? 'sqlite-k5b2-token-secret';
  // GL4-FIX1 F1: private views require an explicitly injected provider (test seam, per-fixture).
  const privateKeyProvider = opts.backendOptions?.privateKeyProvider ?? createInMemoryPrivateKeyProvider();
  const blockedViews = new Set<string>();
  let fenceValidator: ((scope: { tenantId: string; workspaceId: string }, fence: WriterFence | null, op: 'write' | 'publish' | 'maintain') => void) | undefined;

  const kernel = createSqliteKernel({
    path: dbPath,
    moduleId: opts.moduleId ?? 'engram-live',
    incarnation: opts.incarnation ?? `inc-sqlite-k5b2-${Math.random().toString(36).slice(2)}`,
    cursorSecret: 'sqlite-k5b2-cursor-secret',
    now: () => new Date(kernelNow).toISOString(),
    authority: opts.authority,
    durable: {
      generations: {
        ...opts.backendOptions,
        tokenSecret,
        privateKeyProvider,
        ...(opts.separateBackendClock
          ? {
              backendClock: () => new Date(backendNow).toISOString(),
              nowMs: () => backendNow,
            }
          : {
              backendClock: () => new Date(kernelNow).toISOString(),
              nowMs: () => kernelNow,
            }),
      },
      ...(opts.generation?.fencing === 'required' ? { fences: true } : {}),
      ...(opts.durableLifecycle ? { journal: true, fences: true, lifecycle: true } : {}),
    },
    generation: opts.generation,
  });
  if (dir) opened.push({ kernel, dir });

  const genBackend = kernel.generations!;
  genBackend.setBarrierChecker((_scope, view) => blockedViews.has(view));

  const grant = makeGrant({ moduleId: opts.moduleId ?? 'engram-live' });
  const bound = kernel.bindNew(grant) as unknown as ScopedRuntime;
  const descDigest = opts.generation?.descriptor ? generationDescriptorDigest(opts.generation.descriptor) : null;
  const scopeKey = JSON.stringify([kernel.moduleId, kernel.incarnation, bound.scope.tenantId, bound.scope.workspaceId]);

  const commitCtx = (op: 'write' | 'publish' | 'maintain' = 'maintain', fence: WriterFence | null = null): QualifiedAuthorityCommitContext => ({
    moduleId: kernel.moduleId,
    scope: bound.scope,
    storeIncarnation: kernel.incarnation,
    requiredOperation: op,
    fence,
    descriptorDigest: descDigest,
    descriptor: opts.generation?.descriptor ?? null,
    kernelClock: () => new Date(kernelNow).toISOString(),
    assertCommitAuthority: async () => {
      bound.requireOperation(op);
      if (fenceValidator) fenceValidator(bound.scope, fence, op);
    },
  });

  const backendAdapter = {
    disposeGenerationsMandatory: (ctx: QualifiedAuthorityCommitContext, view: string) =>
      genBackend.disposeGenerationsMandatory(ctx, view),
    purgeViewGenerations: (ctx: QualifiedAuthorityCommitContext, view: string, privacy: 'committed' | 'private') =>
      genBackend.purgeViewGenerations(ctx, view, privacy),
    lifecycleEvidence: (ctx: QualifiedAuthorityCommitContext, genId: string) => genBackend.lifecycleEvidence(ctx, genId),
    corruptGeneration: (genId: string) => genBackend.corruptGeneration(genId),
    raiseObservationFrontier: (view: string, domain: string, value: string) =>
      genBackend.raiseObservationFrontier(view, domain as `${number}`, value as `${number}`),
    pruneReport: (genId: string) => genBackend.pruneReport(genId),
    reclaimExpiredV2Metadata: (nowIso?: string) => genBackend.reclaimExpiredV2Metadata(nowIso),
    setPreCommitHook: (fn: (() => void) | undefined) => genBackend.setPreCommitHook(fn),
    setCommitDelayHook: (fn: (() => void) | undefined) => genBackend.setPreCommitHook(fn),
    setFenceValidator: (
      fn: ((scope: { tenantId: string; workspaceId: string }, fence: WriterFence | null, op: 'write' | 'publish' | 'maintain') => void) | undefined,
    ) => {
      fenceValidator = fn;
      genBackend.setFenceChecker(fn);
    },
    setViewBarrier: (view: string, blocked: boolean) => {
      if (blocked) blockedViews.add(view);
      else blockedViews.delete(view);
    },
    stagedRecordKeys: (genId: string): string[] => {
      const rows = kernel.engine.db
        .prepare("SELECT entry_key AS entryKey FROM cm_gen_staged_entries WHERE scope_key = ? AND generation = ? AND kind = 'r' AND is_canonical_ref = 0")
        .all(scopeKey, genId) as unknown as readonly { entryKey: string }[];
      return rows.map((r) => r.entryKey);
    },
    hasCanonicalRecord: (key: string): string | undefined => {
      const row = kernel.engine.db
        .prepare('SELECT value_text AS valueText FROM cm_gen_canonical_records WHERE scope_key = ? AND record_key = ?')
        .get(scopeKey, key) as { valueText: string } | undefined;
      return row?.valueText;
    },
    serializedStateContains: (needle: string): boolean => {
      const tables = kernel.engine.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'cm_gen_%'")
        .all() as unknown as readonly { name: string }[];
      for (const t of tables) {
        const rows = kernel.engine.db.prepare(`SELECT * FROM "${t.name}"`).all() as unknown[];
        if (JSON.stringify(rows).includes(needle)) return true;
      }
      return false;
    },
    tamperStaged: (genId: string, mutator: (draft: TamperDraft) => void): void => {
      const rows = kernel.engine.db
        .prepare('SELECT kind, entry_key AS entryKey, value_text AS valueText, is_null AS "isNull", stamp FROM cm_gen_staged_entries WHERE scope_key = ? AND generation = ?')
        .all(scopeKey, genId) as unknown as readonly {
        kind: 'r' | 'p' | 'm' | 'l';
        entryKey: string;
        valueText: string | null;
        isNull: number;
        stamp: string | null;
      }[];
      const stamps = new Map<string, string | null>();
      const draft: TamperDraft = { records: {}, projections: {}, memberships: {}, relationships: {} };
      for (const r of rows) {
        stamps.set(`${r.kind}:${r.entryKey}`, r.stamp);
        if (r.kind === 'r') draft.records[r.entryKey] = Number(r.isNull) === 1 ? null : r.valueText;
        else if (r.kind === 'p') draft.projections[r.entryKey] = Number(r.isNull) === 1 ? null : r.valueText;
        else if (r.kind === 'm') draft.memberships[r.entryKey] = r.valueText === '1';
        else if (r.kind === 'l' && r.valueText) {
          draft.relationships[r.entryKey] = JSON.parse(r.valueText) as TamperDraft['relationships'][string];
        }
      }
      mutator(draft);
      kernel.engine.db.prepare('DELETE FROM cm_gen_staged_entries WHERE scope_key = ? AND generation = ?').run(scopeKey, genId);
      const ins = kernel.engine.db.prepare(
        `INSERT INTO cm_gen_staged_entries(scope_key, generation, kind, entry_key, is_canonical_ref, value_text, is_null, stamp)
         VALUES(?, ?, ?, ?, 0, ?, ?, ?)`,
      );
      for (const [k, v] of Object.entries(draft.records)) {
        ins.run(scopeKey, genId, 'r', k, v === null ? null : v, v === null ? 1 : 0, stamps.get(`r:${k}`) ?? null);
      }
      for (const [k, v] of Object.entries(draft.projections)) {
        ins.run(scopeKey, genId, 'p', k, v === null ? null : v, v === null ? 1 : 0, stamps.get(`p:${k}`) ?? null);
      }
      for (const [k, v] of Object.entries(draft.memberships)) {
        ins.run(scopeKey, genId, 'm', k, v ? '1' : '0', 0, stamps.get(`m:${k}`) ?? null);
      }
      for (const [k, rel] of Object.entries(draft.relationships)) {
        ins.run(scopeKey, genId, 'l', k, JSON.stringify(rel), 0, stamps.get(`l:${k}`) ?? null);
      }
    },
    plantBoundaryTokenForTest: (
      moduleId: string,
      storeIncarnation: string,
      scope: { tenantId: string; workspaceId: string },
      views: readonly string[],
      generations: Readonly<Record<string, string | null>>,
      nullAtZero: Readonly<Record<string, boolean>>,
      issuedAt: string,
    ): string => {
      const normalizedViews = [...views].sort(cmpCodeUnit);
      const sk = JSON.stringify([moduleId, storeIncarnation, scope.tenantId, scope.workspaceId]);
      const policy = genBackend.leasePolicyV2!;
      const expiresAtMs = Date.parse(issuedAt) + 10_000;
      const horizonMs = expiresAtMs + policy.pinMetadataRetentionMs;
      const tokenId = `tok-planted-${Math.random().toString(36).slice(2)}`;
      const viewRefs: string[] = [];
      const genByRef: Record<string, string | null> = {};
      const nullAtZeroByRef: Record<string, boolean> = {};
      for (const v of normalizedViews) {
        const reg = kernel.engine.db
          .prepare('SELECT view_ref AS viewRef FROM cm_gen_view_registry WHERE scope_key = ? AND view_name = ?')
          .get(sk, v) as { viewRef: string } | undefined;
        const vRef = reg?.viewRef ?? `view-planted-${v}`;
        viewRefs.push(vRef);
        genByRef[vRef] = generations[v] ?? null;
        nullAtZeroByRef[vRef] = nullAtZero[v] ?? false;
      }
      const payload = canonicalJcs({
        authorityBinding: grant.moduleAuthority === undefined ? null : {
          issuer: grant.issuer,
          authorityRevision: grant.authorityRevision,
          policyRevision: grant.policyRevision,
          moduleAuthority: grant.moduleAuthority ?? null,
        },
        expiresAtMs,
        generations,
        horizonMs,
        issuedAt,
        moduleId,
        nullAtZero,
        scope,
        storeIncarnation,
        tokenId,
        views: normalizedViews,
      });
      const token = `bdt-${createHmac('sha256', tokenSecret).update(payload, 'utf8').digest('hex')}`;
      kernel.engine.db
        .prepare(
          `INSERT INTO cm_gen_boundary_tokens(
             scope_key, token, token_id, module_id, tenant_id, workspace_id, store_incarnation,
             view_refs_json, authority_binding_json, generations_by_ref_json, null_at_zero_by_ref_json,
             issued_at, expires_at_ms, horizon_ms
           ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
        )
        .run(
          sk,
          token,
          tokenId,
          moduleId,
          scope.tenantId,
          scope.workspaceId,
          storeIncarnation,
          JSON.stringify(viewRefs),
          JSON.stringify(genByRef),
          JSON.stringify(nullAtZeroByRef),
          issuedAt,
          expiresAtMs,
          horizonMs,
        );
      return token;
    },
    insertLegacyPinRow: (
      moduleId: string,
      storeIncarnation: string,
      scope: { tenantId: string; workspaceId: string },
      pinId: string,
      row: { generations: Record<string, string | null>; expiresAt: string; released: boolean },
    ): void => {
      const sk = JSON.stringify([moduleId, storeIncarnation, scope.tenantId, scope.workspaceId]);
      kernel.engine.db
        .prepare(
          `INSERT INTO cm_gen_pins(
             scope_key, pin, module_id, tenant_id, workspace_id, store_incarnation,
             generations_json, issued_at, expires_at, released
           ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          sk,
          pinId,
          moduleId,
          scope.tenantId,
          scope.workspaceId,
          storeIncarnation,
          JSON.stringify(row.generations),
          '2026-12-10T00:00:00.000Z',
          row.expiresAt,
          row.released ? 1 : 0,
        );
    },
  };

  const fixture: GenerationFixture = {
    capability: (profile) => bound.capability(profile),
    open: (): GenerationTarget => {
      const gen = bound.generationsExact(CLAIM_GEN);
      const v1 = bound.leasedSnapshotsV1();
      return {
        begin: (view) => gen.begin(view),
        stage: (h, input) => gen.stage(h, input),
        sealStep: (h, budget) => gen.sealStep(h, budget),
        publish: (h, input) => gen.publish(h, input),
        abort: (h) => gen.abort(h),
        rebase: async (h) => {
          const res = await gen.rebase(h);
          assert.equal(res.outcome, 'rebased');
          return res;
        },
        state: (v, id) => gen.state(v, id),
        pointer: (v) => gen.pointer(v),
        readRecord: (v, k) => gen.readRecord(v, k),
        readProjection: (v, k) => gen.readProjection(v, k),
        receipt: (v, id) => gen.receipt(v, id),
        journal: (v) => gen.journal(v),
        dispose: (v) => gen.dispose(v),
        pin: (views, ttlMs) => v1.pin(views, ttlMs),
        readPinned: (pin, v, k) => v1.readPinned(pin, v, k),
        release: (pin) => v1.release(pin),
      };
    },
    advance: (ms) => {
      kernelNow += ms;
      backendNow += ms;
    },
    failNextCommit: () => genBackend.failNextCommit(),
    dropGeneration: (id) => genBackend.corruptGeneration(id),
  };

  return {
    kernel,
    backend: backendAdapter,
    bound,
    grant,
    fixture,
    commitCtx,
    nowIso: () => new Date(kernelNow).toISOString(),
    backendNowIso: () => new Date(backendNow).toISOString(),
    advanceKernel: (ms: number) => {
      kernelNow += ms;
    },
    advanceBackend: (ms: number) => {
      backendNow += ms;
    },
    advanceBoth: (ms: number) => {
      kernelNow += ms;
      backendNow += ms;
    },
    scopeKeyFor: (scope: { tenantId: string; workspaceId: string }) => backendScopeKey(scope),
  };
};

// ============================================================================
// Astra GL1 named RED + Complete K5b-2 Corpus on Real SQLite (MAJOR 5)
// ============================================================================

describe('S2g complete K5b-2 corpus on durable SQLite', () => {
  it('generation-pin-survives-rebase', async () => {
    const ctx = createSqliteIndexedFixture({
      generation: {
        descriptor: {
          recordRules: [
            { prefix: 'commit:', mutability: 'immutable-canonical' },
            { prefix: 'ref:', mutability: 'mutable-visibility', observationDomain: 'refs' },
          ],
          observationDomains: ['refs'],
          privateViewPrefixes: [],
          allowMutableProjectionTombstones: true,
        },
        requiredClaims: CONSUMER_CLAIM_REQUIREMENTS['local-live'],
      },
    });
    const gen = ctx.bound.generationsExact(CLAIM_GEN);
    const v2 = ctx.bound.leasedSnapshotsV2(CLAIM_V2);

    const g0 = await gen.begin('repo:main');
    await gen.stage(g0, {
      records: { 'ref:main': 'c0', 'commit:c0': 'body-c0' },
      observationFrontier: { domains: { refs: '1' } },
    });
    await sealAllPort(gen, g0);
    await gen.publish(g0, { metadata: 'G0' });

    const pinG0 = await v2.pin(['repo:main'], 60_000);
    expect(pinG0.profile).toBe('leased-snapshots-v2');
    expect(pinG0.generations['repo:main']).toBe(g0.generation);
    expect(Object.isFrozen(pinG0)).toBe(true);
    expect(Object.isFrozen(pinG0.boundaryToken)).toBe(true);

    const historical = await gen.begin('repo:main');
    const hot = await gen.begin('repo:main');
    await gen.stage(historical, {
      records: { 'commit:c-1': 'body-old', 'ref:main': 'c-stale' },
      observationFrontier: { domains: { refs: '1' } },
    });
    await sealAllPort(gen, historical);

    await gen.stage(hot, {
      records: { 'ref:main': 'c1', 'commit:c1': 'body-c1' },
      observationFrontier: { domains: { refs: '2' } },
    });
    await sealAllPort(gen, hot);
    await gen.publish(hot, { metadata: 'G1' });

    await expectCode(() => gen.publish(historical, { metadata: 'H' }), 'cas-conflict', 'stale base rejected');
    const rebased = await gen.rebase(historical);
    assert.equal(rebased.outcome, 'rebased');
    expect(rebased.base.generation).toBe(hot.generation);
    expect(rebased.droppedRecords).toEqual(['ref:main']);
    await sealAllPort(gen, rebased);
    await gen.publish(rebased, { metadata: 'G2' });

    expect(await v2.readPinned(pinG0, 'repo:main', 'ref:main')).toBe('c0');
    expect(await v2.readPinned(pinG0, 'repo:main', 'commit:c-1')).toBeNull();
    expect(await gen.readRecord('repo:main', 'ref:main')).toBe('c1');
    expect(await gen.readRecord('repo:main', 'commit:c-1')).toBe('body-old');
    const disposedWhilePinned = await gen.dispose('repo:main');
    expect(disposedWhilePinned).not.toContain(g0.generation);
    expect(disposedWhilePinned).toContain(historical.generation);
    expect(disposedWhilePinned).toContain(hot.generation);

    ctx.advanceBoth(60_000);
    await expectReason(() => v2.readPinned(pinG0, 'repo:main', 'ref:main'), 'expired', 'expired v2 pin');
    const reopened = await v2.pin(['repo:main'], 60_000, { reopenBoundary: pinG0.boundaryToken });
    expect(reopened.generations['repo:main']).toBe(g0.generation);
    expect(await v2.readPinned(reopened, 'repo:main', 'ref:main')).toBe('c0');

    await v2.release(reopened);
    expect(await gen.dispose('repo:main')).toContain(g0.generation);
    await expectReason(
      () => v2.pin(['repo:main'], 60_000, { reopenBoundary: reopened.boundaryToken }),
      'not-retained',
      'reopening reclaimed G0 reports not-retained',
    );
  });

  it('E0-1: begin captures generation and pointer version and the caller cannot refresh the base', async () => {
    await beginCapturesBaseCase(createSqliteIndexedFixture().fixture);
  });

  it('E0-2: hot work published as G1 makes a historical publication against G0 fail and a rebase keeps the newer observations', async () => {
    await staleBaseRaceCase(createSqliteIndexedFixture().fixture);

    const immDesc: GenerationDescriptorConfig = {
      recordRules: [
        { prefix: 'commit:', mutability: 'immutable-canonical' },
        { prefix: 'ref:', mutability: 'mutable-visibility', observationDomain: 'refs' },
      ],
      observationDomains: ['refs'],
      privateViewPrefixes: [],
      allowMutableProjectionTombstones: false,
    };
    const imm = createSqliteIndexedFixture({ generation: { descriptor: immDesc } });
    const gImm = imm.bound.generationsExact(CLAIM_GEN);
    const g0 = await gImm.begin('v-imm');
    await gImm.stage(g0, { records: { 'ref:main': 'c0', 'commit:c0': 'old' }, observationFrontier: { domains: { refs: '1' } } });
    await sealAllPort(gImm, g0);
    await gImm.publish(g0, { metadata: 'G0' });
    const hist = await gImm.begin('v-imm');
    const hot = await gImm.begin('v-imm');
    await gImm.stage(hist, { records: { 'commit:c-1': 'history', 'ref:main': 'c-stale', 'commit:c0': 'old-revalidated' }, observationFrontier: { domains: { refs: '1' } } });
    await sealAllPort(gImm, hist);
    await gImm.stage(hot, { records: { 'ref:main': 'c1', 'commit:c1': 'new' }, observationFrontier: { domains: { refs: '2' } } });
    await sealAllPort(gImm, hot);
    await gImm.publish(hot, { metadata: 'G1' });
    await expectCode(() => gImm.rebase(hist), 'idempotency-conflict', 'immutable commit byte change fails rebase');
    expect(await gImm.state('v-imm', hist.generation)).toBe('sealed');

    const mutDesc: GenerationDescriptorConfig = {
      recordRules: [
        { prefix: 'commit:', mutability: 'mutable-visibility', observationDomain: 'refs' },
        { prefix: 'ref:', mutability: 'mutable-visibility', observationDomain: 'refs' },
      ],
      observationDomains: ['refs'],
      privateViewPrefixes: [],
      allowMutableProjectionTombstones: false,
    };
    const mut = createSqliteIndexedFixture({ generation: { descriptor: mutDesc } });
    const gMut = mut.bound.generationsExact(CLAIM_GEN);
    const mg0 = await gMut.begin('v-mut');
    await gMut.stage(mg0, { records: { 'ref:main': 'c0', 'commit:c0': 'old' }, observationFrontier: { domains: { refs: '1' } } });
    await sealAllPort(gMut, mg0);
    await gMut.publish(mg0, { metadata: 'G0' });
    const mHist = await gMut.begin('v-mut');
    const mHot = await gMut.begin('v-mut');
    await gMut.stage(mHist, { records: { 'commit:c-1': 'history', 'ref:main': 'c-stale', 'commit:c0': 'old-revalidated' }, observationFrontier: { domains: { refs: '2' } } });
    await sealAllPort(gMut, mHist);
    await gMut.stage(mHot, { records: { 'ref:main': 'c1', 'commit:c1': 'new' }, observationFrontier: { domains: { refs: '2' } } });
    await sealAllPort(gMut, mHot);
    await gMut.publish(mHot, { metadata: 'G1' });
    const mReb = await gMut.rebase(mHist);
    assert.equal(mReb.outcome, 'rebased');
    await sealAllPort(gMut, mReb);
    await gMut.publish(mReb, { metadata: 'G2' });
    expect(await gMut.readRecord('v-mut', 'commit:c0')).toBe('old-revalidated');
    expect(await gMut.readRecord('v-mut', 'ref:main')).toBe('c1');
  });

  it('E0-3: sealing freezes input and publication changes pointer metadata projections receipt and journal visibility atomically', async () => {
    await sealPublishAtomicCase(createSqliteIndexedFixture().fixture);
  });

  it('E0-4 & E0-5: leased pin lifetime, v1 contract, mandatory disposal and view purge', async () => {
    await leasedPinCase(createSqliteIndexedFixture().fixture);

    const noV1 = createSqliteIndexedFixture({ backendOptions: { claims: [CLAIM_GEN] } }).bound;
    expectSyncCode(() => noV1.leasedSnapshotsV1(), 'unsupported-profile', 'leasedSnapshotsV1 throws synchronously without v1');

    const full = createSqliteIndexedFixture();
    const v1: LeasedSnapshotsV1Port = full.bound.leasedSnapshotsV1();
    await expectCode(() => v1.readPinned({ pin: 'pin-missing', generations: { v: null }, expiresAt: '2099-01-01T00:00:00.000Z' }, 'v', 'k'), 'not-found', 'unknown pin');
    await expectCode(() => v1.release({ pin: 'pin-missing', generations: { v: null }, expiresAt: '2099-01-01T00:00:00.000Z' }), 'not-found', 'unknown pin release');

    const longPin = await v1.pin(['v-long'], 604_800_001);
    expect(longPin.generations['v-long']).toBeNull();
    await v1.release(longPin);

    const writeOnly = full.kernel.bindNew(makeGrant({ operations: ['write'] })) as unknown as ScopedRuntime;
    await expectDeniedNoReason(() => writeOnly.leasedSnapshotsV1().pin(['v-long'], 1_000), 'ordinary auth denial has reason undefined');

    const idx = createSqliteIndexedFixture();
    const gen = idx.bound.generationsExact(CLAIM_GEN);
    const iv1 = idx.bound.leasedSnapshotsV1();
    const g0 = await gen.begin('v-disp');
    await gen.stage(g0, { records: { k: 'v0' } });
    await sealAllPort(gen, g0);
    await gen.publish(g0, { metadata: 'G0' });
    const pin0 = await iv1.pin(['v-disp'], 60_000);
    const g1 = await gen.begin('v-disp');
    await gen.stage(g1, { records: { k: 'v1' } });
    await sealAllPort(gen, g1);
    await gen.publish(g1, { metadata: 'G1' });
    await idx.backend.disposeGenerationsMandatory(idx.commitCtx('maintain'), 'v-disp');
    await expectReason(() => iv1.readPinned(pin0, 'v-disp', 'k'), 'not-retained', 'v1 mandatory disposal -> not-retained');

    const pin1 = await iv1.pin(['v-disp'], 60_000);
    await idx.backend.purgeViewGenerations(idx.commitCtx('maintain'), 'v-disp', 'committed');
    await expectReason(() => iv1.readPinned(pin1, 'v-disp', 'k'), 'not-retained', 'v1 view purge -> not-retained');
  });

  it('E0-6 & E0-7: refusal matrix, exact claim negotiation, and memory-shaped v1 runtime compatibility', async () => {
    const idx = createSqliteIndexedFixture();
    expectSyncCode(() => idx.bound.generations(), 'unsupported-profile', 'generations() refused on indexed-only backend');
    expectSyncCode(() => idx.bound.generationsExact({ profile: 'generations-v1', version: '1', digest: '0'.repeat(64) }), 'unsupported-profile', 'wrong digest refused');
    expectSyncCode(() => idx.bound.generationsExact({ profile: 'generations-v1', version: '2', digest: CLAIM_GEN.digest }), 'unsupported-profile', 'wrong version refused');

    const badClaims = createSqliteIndexedFixture({
      backendOptions: {
        claims: [
          { profile: 'generations-v1', version: '1', digest: 'deadbeef'.repeat(8) },
          { profile: 'leased-snapshots-v2', version: '1', digest: CLAIM_V2.digest },
        ],
      },
    });
    expect(badClaims.bound.profiles.map((c) => c.profile)).toEqual(['atomic-units-v1', 'immutable-chains-v1']);
    expectSyncCode(() => badClaims.bound.leasedSnapshotsV2(CLAIM_V2), 'unsupported-profile', 'v2 refused without valid declared v2 claim');

    const noPolicy = createSqliteIndexedFixture({ backendOptions: { leasePolicyV2: undefined } });
    expect(noPolicy.bound.profiles.map((c) => c.profile)).not.toContain('leased-snapshots-v2');
    expectSyncCode(() => noPolicy.bound.leasedSnapshotsV2(CLAIM_V2), 'unsupported-profile', 'v2 refused without leasePolicyV2');

    // E0-7: memory-shaped v1 runtime on SQLite
    const memCtx = createSqliteIndexedFixture({ moduleId: 'engram-memory' });
    expect(memCtx.bound.capability('leased-snapshots-v1').digest).toBe('fa8c5d8bafe904a7be33b9826c0a061d068b5d13ba4754f9e4e3f3135bd5c058');
    const gPort = memCtx.bound.generationsExact(CLAIM_GEN);
    const h0 = await gPort.begin('mem-view');
    await gPort.stage(h0, { records: { m: 'val' } });
    await gPort.sealStep(h0, 10);
    await gPort.publish(h0, { metadata: 'M0' });

    const v1 = memCtx.bound.leasedSnapshotsV1();
    const pinA = await v1.pin(['mem-view'], 10_000);
    expect(await v1.readPinned(pinA, 'mem-view', 'm')).toBe('val');
    await v1.release(pinA);
    await expectReason(() => v1.readPinned(pinA, 'mem-view', 'm'), 'released', 'memory sqlite: released');

    const pinB = await v1.pin(['mem-view'], 10_000);
    memCtx.advanceBoth(10_000);
    await expectReason(() => v1.readPinned(pinB, 'mem-view', 'm'), 'expired', 'memory sqlite: expired');

    const pinC = await v1.pin(['mem-view'], 10_000);
    memCtx.backend.corruptGeneration(h0.generation);
    await expectReason(() => v1.readPinned(pinC, 'mem-view', 'm'), 'not-retained', 'memory sqlite: not-retained');
    await expectCode(() => v1.readPinned({ pin: 'pin-nope', generations: {}, expiresAt: '2099-01-01T00:00:00.000Z' }, 'mem-view', 'm'), 'not-found', 'memory sqlite: unknown pin');
  });

  it('updates PROFILE_IDS, CONSUMER_REQUIREMENTS, CONSUMER_CLAIM_REQUIREMENTS and satisfiesClaimRequirements', () => {
    expect(PROFILE_IDS[PROFILE_IDS.length - 1]).toBe('leased-snapshots-v2');
    expect(Object.isFrozen(PROFILE_IDS)).toBe(true);
    expect(CONSUMER_REQUIREMENTS['local-live']).toContain('leased-snapshots-v2');
    expect(CONSUMER_REQUIREMENTS['local-live']).not.toContain('leased-snapshots-v1');
    expect(CONSUMER_REQUIREMENTS['product-live']).toContain('leased-snapshots-v2');
    expect(CONSUMER_REQUIREMENTS['product-live']).not.toContain('leased-snapshots-v1');
    expect(satisfiesClaimRequirements([CLAIM_GEN, CLAIM_V2], 'local-live')).toBe(true);
    expect(satisfiesClaimRequirements([CLAIM_GEN, CLAIM_V1], 'local-live')).toBe(false);
    expect(satisfiesClaimRequirements([{ ...CLAIM_GEN, digest: '1'.repeat(64) }, CLAIM_V2], 'product-live')).toBe(false);
  });

  it('enforces createSqliteKernel & bind composition rules (R6-N05/N07, R6-N04, R6-N11)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-sqlite-k5b2-comp-'));
    try {
      expectSyncCode(
        () =>
          createSqliteKernel({
            path: join(dir, 'ambig.db'),
            moduleId: 'engram-live',
            durable: { generations: true },
            generation: {
              descriptor: {
                recordRules: [
                  { prefix: 'a:', mutability: 'immutable-canonical' },
                  { prefix: 'a:b:', mutability: 'mutable-visibility' },
                ],
                privateViewPrefixes: [],
                observationDomains: [],
                allowMutableProjectionTombstones: false,
              },
            },
          }),
        'invalid-command',
        'ambiguous prefixes rejected',
      );

      expectSyncCode(
        () =>
          createSqliteKernel({
            path: join(dir, 'nofence.db'),
            moduleId: 'engram-live',
            durable: { generations: true },
            generation: { fencing: 'required' },
          }),
        'invalid-command',
        'fencing without maintenance refused',
      );

      expectSyncCode(
        () =>
          createSqliteKernel({
            path: join(dir, 'unmet.db'),
            moduleId: 'engram-live',
            durable: { generations: { claims: [CLAIM_GEN] } },
            generation: { requiredClaims: [CLAIM_GEN, CLAIM_V2] },
          }),
        'unsupported-profile',
        'unmet requiredClaims refused',
      );

      const desc1: GenerationDescriptorConfig = {
        recordRules: [{ prefix: 'commit:', mutability: 'immutable-canonical' }],
        privateViewPrefixes: [],
        observationDomains: [],
        allowMutableProjectionTombstones: false,
      };
      const desc2: GenerationDescriptorConfig = {
        recordRules: [{ prefix: 'commit:', mutability: 'mutable-visibility' }],
        privateViewPrefixes: [],
        observationDomains: [],
        allowMutableProjectionTombstones: false,
      };

      const noDesc = createSqliteIndexedFixture();
      const ndG = noDesc.bound.generationsExact(CLAIM_GEN);
      const ndH = await ndG.begin('v');
      await ndG.stage(ndH, { records: { 'unclassified:x': 'ok' } });

      const sharedPath = join(dir, 'shared-desc.db');
      const k1 = createSqliteKernel({
        path: sharedPath,
        moduleId: 'engram-live',
        incarnation: 'inc-fixed',
        durable: { generations: true },
        generation: { descriptor: desc1 },
      });
      try {
        const b1 = k1.bindNew(makeGrant()) as unknown as ScopedRuntime;
        const g1 = b1.generationsExact(CLAIM_GEN);
        const h1 = await g1.begin('v');
        await expectCode(() => g1.stage(h1, { records: { 'unclassified:x': 'no' } }), 'invalid-command', 'unclassified key rejected with descriptor');
        await g1.stage(h1, { records: { 'commit:1': 'a' } });
      } finally {
        k1.close();
      }

      const k2 = createSqliteKernel({
        path: sharedPath,
        moduleId: 'engram-live',
        incarnation: 'inc-fixed',
        durable: { generations: true },
        generation: { descriptor: desc2 },
      });
      try {
        const b2 = k2.bindNew(makeGrant()) as unknown as ScopedRuntime;
        await expectCode(() => b2.generationsExact(CLAIM_GEN).begin('v'), 'invalid-command', 'changed descriptor digest on same incarnation refused');
      } finally {
        k2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces executable input validation (SF-2, Rules 3.3 & 6.1) and Q1-A tombstones', async () => {
    const desc: GenerationDescriptorConfig = {
      recordRules: [
        { prefix: 'commit:', mutability: 'immutable-canonical' },
        { prefix: 'ref:', mutability: 'mutable-visibility', observationDomain: 'refs' },
      ],
      membershipRules: [
        { prefix: 'm:imm:', allowRemoval: false },
        { prefix: 'm:mut:', allowRemoval: true, observationDomain: 'refs' },
      ],
      projectionRules: [
        { prefix: 'p:no:', allowTombstone: false },
        { prefix: 'p:ok:', allowTombstone: true, observationDomain: 'refs' },
      ],
      relationshipRules: [
        { relationshipType: 'parent', mutability: 'immutable-canonical' },
        { relationshipType: 'tip', mutability: 'mutable-visibility', observationDomain: 'refs' },
      ],
      privateViewPrefixes: [],
      observationDomains: ['refs'],
      allowMutableProjectionTombstones: true,
    };
    const ctx = createSqliteIndexedFixture({ generation: { descriptor: desc } });
    const g = ctx.bound.generationsExact(CLAIM_GEN);
    const v2 = ctx.bound.leasedSnapshotsV2(CLAIM_V2);

    const g0 = await g.begin('v-tomb');
    await g.stage(g0, {
      records: { 'ref:main': 'c0', 'commit:c0': 'body' },
      projections: { 'p:ok:s': 'sum0' },
      observationFrontier: { domains: { refs: '1' } },
    });
    await sealAllPort(g, g0);
    await g.publish(g0, { metadata: 'G0' });
    const pin0 = await v2.pin(['v-tomb'], 60_000);

    const h = await g.begin('v-tomb');
    await expectCode(() => g.stage(h, { records: { 'commit:c0': null } }), 'invalid-command', 'null on immutable record refused');
    await expectCode(() => g.stage(h, { projections: { 'p:no:x': null } }), 'invalid-command', 'null on disallow-tombstone projection refused');
    await expectCode(() => g.stage(h, { memberships: { 'm:imm:x': false } }), 'invalid-command', 'unauthorized membership removal refused');
    await expectCode(() => g.stage(h, { relationships: [{ kind: 'remove', relation: 'parent', from: 'commit:a', to: 'commit:b' }] }), 'invalid-command', 'immutable relationship removal refused');
    await expectCode(() => g.stage(h, { relationships: [{ kind: 'add', relation: 'unknown-rel', from: 'commit:a', to: 'commit:b' }] }), 'invalid-command', 'unregistered relation refused');
    await expectCode(() => g.stage(h, { records: { 'ref:main': 'c1' }, observationFrontier: { domains: { bogus: '2' } } }), 'invalid-command', 'undeclared domain refused');

    await g.stage(h, {
      records: { 'ref:main': null },
      projections: { 'p:ok:s': null },
      memberships: { 'm:mut:x': false },
      relationships: [{ kind: 'remove', relation: 'tip', from: 'ref:main', to: 'commit:c0' }],
      observationFrontier: { domains: { refs: '2' } },
    });
    await sealAllPort(g, h);
    await g.publish(h, { metadata: 'G1-tomb' });
    expect(await g.readRecord('v-tomb', 'ref:main')).toBeNull();
    expect(await g.readProjection('v-tomb', 'p:ok:s')).toBeNull();
    expect(await v2.readPinned(pin0, 'v-tomb', 'ref:main')).toBe('c0');

    const noDesc = createSqliteIndexedFixture();
    const gNd = noDesc.bound.generationsExact(CLAIM_GEN);
    const hNd = await gNd.begin('v-nd');
    await expectCode(() => gNd.stage(hNd, { memberships: { a: true } }), 'invalid-command', 'memberships require descriptor');
    await expectCode(() => gNd.stage(hNd, { relationships: [{ kind: 'add', relation: 'r', from: 'a', to: 'b' }] }), 'invalid-command', 'relationships require descriptor');
    await expectCode(() => gNd.stage(hNd, { observationFrontier: { domains: { d: '1' } } }), 'invalid-command', 'frontier requires descriptor');
  });

  it('B13 & R6-N02: rejects invalid sealStep budgets before authority and detects any frozen entry tampering', async () => {
    const desc: GenerationDescriptorConfig = {
      recordRules: [{ prefix: 'r:', mutability: 'mutable-visibility' }],
      membershipRules: [{ prefix: 'm:', allowRemoval: true }],
      projectionRules: [{ prefix: 'p:', allowTombstone: false }],
      relationshipRules: [{ relationshipType: 'rel', mutability: 'mutable-visibility' }],
      privateViewPrefixes: [],
      observationDomains: [],
      allowMutableProjectionTombstones: false,
    };
    const ctx = createSqliteIndexedFixture({ generation: { descriptor: desc } });
    const readOnly = (ctx.kernel.bindNew(makeGrant({ operations: ['read'] })) as unknown as ScopedRuntime).generationsExact(CLAIM_GEN);
    const dummyHandle = { view: 'v', generation: 'gen-x', base: { generation: null, pointerVersion: 0 } };
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      await expectCode(() => readOnly.sealStep(dummyHandle, bad), 'invalid-command', `budget ${String(bad)} rejected before authority`);
    }

    const g = ctx.bound.generationsExact(CLAIM_GEN);
    const h = await g.begin('v-seal');
    await g.stage(h, {
      records: { 'r:1': 'v1' },
      projections: { 'p:1': 'pv1' },
      memberships: { 'm:1': true, 'm:2': false },
      relationships: [
        { kind: 'add', relation: 'rel', from: 'r:1', to: 'r:2' },
        { kind: 'remove', relation: 'rel', from: 'r:2', to: 'r:3' },
      ],
    });
    expect(await g.sealStep(h, 1)).toEqual({ state: 'sealing', remaining: 5 });

    const hClean = await g.begin('v-seal-clean');
    await g.stage(hClean, {
      records: { 'r:1': 'v1' },
      projections: { 'p:1': 'pv1' },
      memberships: { 'm:1': true, 'm:2': false },
      relationships: [
        { kind: 'add', relation: 'rel', from: 'r:1', to: 'r:2' },
        { kind: 'remove', relation: 'rel', from: 'r:2', to: 'r:3' },
      ],
    });
    expect(await sealAllPort(g, hClean)).toBe(6);

    ctx.backend.tamperStaged(h.generation, (d) => { d.records['r:1'] = 'tampered'; });
    await expectCode(() => g.sealStep(h, 5), 'invalid-command', 'string mutation detected');
    ctx.backend.tamperStaged(h.generation, (d) => { d.records['r:1'] = 'v1'; d.memberships['m:1'] = false; });
    await expectCode(() => g.sealStep(h, 5), 'invalid-command', 'membership true->false detected');
    const secondRelKey = JSON.stringify(['rel', 'r:2', 'r:3']);
    ctx.backend.tamperStaged(h.generation, (d) => {
      d.memberships['m:1'] = true;
      d.relationships[secondRelKey] = { ...d.relationships[secondRelKey]!, kind: 'add' };
    });
    await expectCode(() => g.sealStep(h, 5), 'invalid-command', 'relationship remove->add detected');
    ctx.backend.tamperStaged(h.generation, (d) => {
      d.relationships[secondRelKey] = { ...d.relationships[secondRelKey]!, kind: 'remove' };
      delete d.projections['p:1'];
    });
    await expectCode(() => g.sealStep(h, 5), 'invalid-command', 'entry removal detected');
    ctx.backend.tamperStaged(h.generation, (d) => { d.projections['p:1'] = null; });
    await expectCode(() => g.sealStep(h, 5), 'invalid-command', 'unauthorized null detected');
    ctx.backend.tamperStaged(h.generation, (d) => { d.projections['p:1'] = 'pv1'; });
    expect(await g.sealStep(h, 5)).toEqual({ state: 'sealed', remaining: 0 });
  });

  it('R6-N04 & dispose: enforces caller and maintenance fences and preserves receipt/journal after reclamation', async () => {
    let activeMaintFence: WriterFence | null = { fenceId: 'maint-1', epoch: '1' };
    const ctx = createSqliteIndexedFixture({
      generation: {
        fencing: 'required',
        maintenance: { maintenanceFence: () => activeMaintFence },
      },
    });
    ctx.backend.setFenceValidator((_scope, fence, op) => {
      if (!fence) throw new StorageDeniedError('missing fence');
      if (op === 'maintain' && fence.epoch === '0') throw new StorageDeniedError('stale maintenance fence');
      if (op !== 'maintain' && fence.epoch === '0') throw new StorageDeniedError('stale caller fence');
    });

    const g = ctx.bound.generationsExact(CLAIM_GEN);
    const v1 = ctx.bound.leasedSnapshotsV1();
    const v2 = ctx.bound.leasedSnapshotsV2(CLAIM_V2);
    const goodFence: WriterFence = { fenceId: 'w-1', epoch: '1' };
    const staleFence: WriterFence = { fenceId: 'w-1', epoch: '0' };
    ctx.kernel.provisionFence(ctx.bound.scope, ctx.grant.principalId, goodFence);

    await expectDeniedNoReason(() => g.begin('v-f'), 'missing caller fence');
    await expectDeniedNoReason(() => g.begin('v-f', undefined, { fence: staleFence }), 'stale caller fence');

    const g0 = await g.begin('v-f', undefined, { fence: goodFence });
    await g.stage(g0, { records: { a: '0' } }, { fence: goodFence });
    await sealAllPort(g, g0, goodFence);
    const r0 = await g.publish(g0, { metadata: 'G0' }, { fence: goodFence });
    const pinV1 = await v1.pin(['v-f'], 60_000);

    const g1 = await g.begin('v-f', undefined, { fence: goodFence });
    await g.stage(g1, { records: { a: '1' } }, { fence: goodFence });
    await sealAllPort(g, g1, goodFence);
    await g.publish(g1, { metadata: 'G1' }, { fence: goodFence });
    const pinV2 = await v2.pin(['v-f'], 60_000);

    const g2 = await g.begin('v-f', undefined, { fence: goodFence });
    await g.stage(g2, { records: { a: '2' } }, { fence: goodFence });
    await sealAllPort(g, g2, goodFence);
    await g.publish(g2, { metadata: 'G2' }, { fence: goodFence });

    expect(await g.dispose('v-f')).toEqual([]);

    activeMaintFence = null;
    await expectDeniedNoReason(() => g.dispose('v-f'), 'null maintenance fence denied');
    activeMaintFence = { fenceId: 'maint-1', epoch: '0' };
    await expectDeniedNoReason(() => g.dispose('v-f'), 'stale maintenance fence denied');

    await v1.release(pinV1);
    await v2.release(pinV2);
    activeMaintFence = { fenceId: 'maint-1', epoch: '2' };
    const disposed = await g.dispose('v-f');
    expect(Object.isFrozen(disposed)).toBe(true);
    expect([...disposed]).toEqual([g0.generation, g1.generation].sort());
    expect(await g.state('v-f', g0.generation)).toBeNull();
    expect(await g.receipt('v-f', g0.generation)).toEqual(r0);
    expect((await g.journal('v-f')).length).toBe(3);

    const noMaintain = (ctx.kernel.bindNew(makeGrant({ operations: ['read', 'write', 'publish'] })) as unknown as ScopedRuntime).generationsExact(CLAIM_GEN);
    await expectDeniedNoReason(() => noMaintain.dispose('v-f'), 'dispose requires maintain');
  });

  it('R6-N08: enforces handle resolution precedence', async () => {
    const ctx = createSqliteIndexedFixture();
    const g = ctx.bound.generationsExact(CLAIM_GEN);
    const h = await g.begin('v-prec');
    await g.abort(h);
    await g.dispose('v-prec');

    const badBase = { ...h, base: { generation: 'gen-other', pointerVersion: 99 } };
    await expectCode(() => g.stage(badBase, { records: { a: '1' } }), 'not-found', 'reclaimed stage mismatched base -> not-found');
    await expectCode(() => g.sealStep(badBase, 1), 'not-found', 'reclaimed sealStep mismatched base -> not-found');
    await expectCode(() => g.publish(badBase, { metadata: 'm' }), 'not-found', 'reclaimed publish mismatched base -> not-found');
    await expectCode(() => g.abort(badBase), 'not-found', 'reclaimed abort mismatched base -> not-found');

    for (const badId of ['', '__proto__']) {
      await expectCode(() => g.stage({ view: 'v-prec', generation: badId, base: h.base }, { records: { a: '1' } }), 'invalid-command', `bad id ${badId}`);
    }

    await expectCode(() => g.rebase(h), 'not-found', 'rebase of reclaimed aborted generation -> not-found');
  });

  it('B8 (a1, a2, b, c, d, e, f, g, h): observation frontiers, untouched domains and closure consistency', async () => {
    const b8Descriptor: GenerationDescriptorConfig = {
      recordRules: [
        { prefix: 'ref:', mutability: 'mutable-visibility', observationDomain: 'refs', dependentProjections: ['p:ref:'] },
        { prefix: 'tag:', mutability: 'mutable-visibility', observationDomain: 'tags' },
        { prefix: 'commit:', mutability: 'immutable-canonical' },
      ],
      membershipRules: [
        { prefix: 'm:ref:', allowRemoval: true, observationDomain: 'refs' },
        { prefix: 'm:imm:', allowRemoval: false },
      ],
      projectionRules: [{ prefix: 'p:ref:', allowTombstone: true, observationDomain: 'refs' }],
      relationshipRules: [
        { relationshipType: 'points', mutability: 'mutable-visibility', observationDomain: 'refs' },
        { relationshipType: 'parent', mutability: 'immutable-canonical' },
      ],
      privateViewPrefixes: [],
      observationDomains: ['refs', 'tags'],
      allowMutableProjectionTombstones: true,
    };

    const ctx = createSqliteIndexedFixture({ generation: { descriptor: b8Descriptor } });
    const g = ctx.bound.generationsExact(CLAIM_GEN);

    const g0 = await g.begin('v-b8');
    await g.stage(g0, {
      records: { 'ref:a': '1', 'ref:b': '1', 'tag:v1': 't1', 'commit:c1': 'body' },
      projections: { 'p:ref:a': 'pa1', 'p:ref:b': 'pb1' },
      observationFrontier: { domains: { refs: '7', tags: '3' } },
    });
    await sealAllPort(g, g0);
    await g.publish(g0, { metadata: 'G0' });

    const hA1 = await g.begin('v-b8');
    await g.stage(hA1, { records: { 'ref:a': 'a8' }, observationFrontier: { domains: { refs: '8' } } });
    await g.stage(hA1, { records: { 'ref:b': 'b11' }, observationFrontier: { domains: { refs: '11' } } });

    const g1 = await g.begin('v-b8');
    await g.stage(g1, { records: { 'ref:other': 'o10' }, observationFrontier: { domains: { refs: '10' } } });
    await sealAllPort(g, g1);
    await g.publish(g1, { metadata: 'G1-f10' });
    await expectCode(() => g.sealStep(hA1, 10), 'cas-conflict', 'B8 (a1): seal-time stale frontier on A@8');

    const hTagStale = await g.begin('v-b8');
    await g.stage(hTagStale, { records: { 'tag:v1': 'old' }, observationFrontier: { domains: { tags: '2' } } });
    await expectCode(() => g.sealStep(hTagStale, 5), 'cas-conflict', 'B8 (f): untouched domain tags=3 preserved');

    const hA2 = await g.begin('v-b8');
    await g.stage(hA2, { records: { 'ref:a': 'a10' }, observationFrontier: { domains: { refs: '10' } } });
    await sealAllPort(g, hA2);
    ctx.backend.raiseObservationFrontier('v-b8', 'refs', '12');
    const ptrBefore = await g.pointer('v-b8');
    try {
      await g.publish(hA2, { metadata: 'should-fail' });
      assert.fail('B8 (a2): expected publish-time stale observation frontier');
    } catch (err) {
      assert.ok(isStorageError(err));
      assert.equal(err.code, 'cas-conflict');
      assert.equal(err.message, 'stale observation frontier');
    }
    expect(await g.pointer('v-b8')).toEqual(ptrBefore);

    const hOrd = await g.begin('v-b8');
    await g.stage(hOrd, { records: { 'ref:c': 'stale' }, observationFrontier: { domains: { refs: '11' } } });
    await expectCode(() => g.sealStep(hOrd, 5), 'cas-conflict', 'B8 (b): ordinary stale capture');

    const hMem = await g.begin('v-b8');
    await g.stage(hMem, { memberships: { 'm:ref:x': false }, observationFrontier: { domains: { refs: '11' } } });
    await expectCode(() => g.sealStep(hMem, 5), 'cas-conflict', 'B8 (c): stale membership removal');
    await expectCode(() => g.stage(hMem, { memberships: { 'm:imm:x': false } }), 'invalid-command', 'B8 (c): unauthorized membership removal');

    const hRel = await g.begin('v-b8');
    await g.stage(hRel, { relationships: [{ kind: 'add', relation: 'points', from: 'ref:a', to: 'commit:c1' }], observationFrontier: { domains: { refs: '11' } } });
    await expectCode(() => g.sealStep(hRel, 5), 'cas-conflict', 'B8 (d): stale relationship stamp');
    await expectCode(() => g.stage(hRel, { relationships: [{ kind: 'remove', relation: 'parent', from: 'commit:c1', to: 'commit:c0' }] }), 'invalid-command', 'B8 (d): immutable relationship removal');

    const hReb = await g.begin('v-b8');
    await g.stage(hReb, { records: { 'ref:stay': 's12' }, observationFrontier: { domains: { refs: '12' } } });
    const hHot2 = await g.begin('v-b8');
    await g.stage(hHot2, { records: { 'ref:hot2': 'h15' }, observationFrontier: { domains: { refs: '15' } } });
    await sealAllPort(g, hHot2);
    await g.publish(hHot2, { metadata: 'G2-f15' });
    const rebE = await g.rebase(hReb);
    assert.equal(rebE.outcome, 'rebased');
    await g.stage(rebE, { records: { 'ref:fresh': 'f20' }, observationFrontier: { domains: { refs: '20' } } });
    await expectCode(() => g.sealStep(rebE, 10), 'cas-conflict', 'B8 (e): old stamp 12 not upgraded by later stage@20');

    const hG = await g.begin('v-b8');
    await g.stage(hG, { records: { 'ref:x': 'v1' }, observationFrontier: { domains: { refs: '20' } } });
    await expectCode(() => g.stage(hG, { records: { 'ref:x': 'v2' }, observationFrontier: { domains: { refs: '19' } } }), 'invalid-command', 'B8 (g): lower-stamp replacement');
    await expectCode(() => g.stage(hG, { records: { 'ref:x': 'v2' }, observationFrontier: { domains: { unknown: '21' } } }), 'invalid-command', 'B8 (g): undeclared domain');

    const hMissPub = await g.begin('v-b8');
    await g.stage(hMissPub, { records: { 'ref:nostamp': 'v' } });
    await expectCode(() => g.sealStep(hMissPub, 5), 'cas-conflict', 'B8 (g): missing stamp with published frontier -> cas-conflict');

    const hMissInit = await g.begin('v-b8-fresh');
    await g.stage(hMissInit, { records: { 'ref:nostamp': 'v' } });
    await expectCode(() => g.sealStep(hMissInit, 5), 'invalid-command', 'B8 (g): missing stamp on initial domain -> invalid-command');

    const hClos = await g.begin('v-b8');
    await g.stage(hClos, {
      records: { 'ref:a': 'a20' },
      memberships: { 'm:ref:a': true },
      projections: { 'p:ref:a': 'pa20' },
      observationFrontier: { domains: { refs: '20' } },
    });
    const hHot3 = await g.begin('v-b8');
    await g.stage(hHot3, { records: { 'ref:a': 'hot-a' }, observationFrontier: { domains: { refs: '20' } } });
    await sealAllPort(g, hHot3);
    await g.publish(hHot3, { metadata: 'G3' });
    const rebH = await g.rebase(hClos, {
      coupledGroups: [[
        { kind: 'record', key: 'ref:a' },
        { kind: 'membership', key: 'm:ref:a' },
        { kind: 'projection', key: 'p:ref:a' },
      ]],
    });
    assert.equal(rebH.outcome, 'rebased');
    expect(rebH.droppedRecords).toEqual(['ref:a']);
    expect(rebH.droppedMemberships).toEqual(['m:ref:a']);
    expect(rebH.droppedProjections).toEqual(['p:ref:a']);

    const hIncons = await g.begin('v-b8');
    await g.stage(hIncons, {
      records: { 'ref:gone': null },
      projections: { 'p:ref:gone': 'dangling' },
      observationFrontier: { domains: { refs: '25' } },
    });
    await expectCode(() => g.sealStep(hIncons, 10), 'invalid-command', 'B8 (h): inconsistent surviving projection rejected at seal');
  });

  it('B9 (a, b, c, d, e, f, g, h, j, k, l, m): covers all recovery outcomes and producer lifecycle', async () => {
    const desc: GenerationDescriptorConfig = {
      recordRules: [{ prefix: 'k:', mutability: 'mutable-visibility' }],
      privateViewPrefixes: ['priv:'],
      observationDomains: [],
      allowMutableProjectionTombstones: false,
    };
    const ctx = createSqliteIndexedFixture({
      generation: {
        descriptor: desc,
        fencing: 'required',
        maintenance: { maintenanceFence: () => ({ fenceId: 'm', epoch: '1' }) },
      },
    });
    const f1: WriterFence = { fenceId: 'w1', epoch: '1' };
    const f2: WriterFence = { fenceId: 'w2', epoch: '2' };
    ctx.kernel.provisionFence(ctx.bound.scope, ctx.grant.principalId, f1);
    ctx.kernel.provisionFence(ctx.bound.scope, ctx.grant.principalId, f2);
    const g = ctx.bound.generationsExact(CLAIM_GEN);

    const publish = async (port: GenerationsPort, view: string, rec: Record<string, string>, meta: string, fence?: WriterFence) => {
      const creds = fence ? { fence } : undefined;
      const h = await port.begin(view, undefined, creds);
      await port.stage(h, { records: rec }, creds);
      await sealAllPort(port, h, fence);
      return port.publish(h, { metadata: meta }, creds);
    };

    await publish(g, 'v-a', { 'k:0': '0' }, 'G0', f1);
    const predA = await g.begin('v-a', { producerGenerationId: 'prod-A' }, { fence: f1 });
    await g.stage(predA, { records: { 'k:1': '1', 'k:2': '2' } }, { fence: f1 });
    await publish(g, 'v-a', { 'k:hot': 'h' }, 'G1', f1);
    const reb1 = await g.rebase(predA, {}, { fence: f1 });
    assert.equal(reb1.outcome, 'rebased');

    const fresh = (ctx.kernel.bindNew(makeGrant()) as unknown as ScopedRuntime).generationsExact(CLAIM_GEN);
    const checkRetry = async (expectedState: string) => {
      const r = await fresh.rebase(predA, { producerGenerationId: 'prod-A' }, { fence: f2 });
      assert.equal(r.outcome, 'rebased');
      expect(r.generation).toBe(reb1.generation);
      expect(r.state).toBe(expectedState);
    };
    await checkRetry('staging');
    await fresh.sealStep(reb1, 1, { fence: f2 });
    await checkRetry('sealing');
    await sealAllPort(fresh, reb1, f2);
    await checkRetry('sealed');
    await fresh.publish(reb1, { metadata: 'G2' }, { fence: f2 });

    const makeSpyPort = (target: GenerationsPort) => {
      const calls = { begin: 0, stage: 0, sealStep: 0, publish: 0, rebase: 0, abort: 0, receipt: 0 };
      const spy: GenerationsPort = {
        begin: (...a) => { calls.begin += 1; return target.begin(...a); },
        stage: (...a) => { calls.stage += 1; return target.stage(...a); },
        sealStep: (...a) => { calls.sealStep += 1; return target.sealStep(...a); },
        publish: (...a) => { calls.publish += 1; return target.publish(...a); },
        rebase: (...a) => { calls.rebase += 1; return target.rebase(...a); },
        abort: (...a) => { calls.abort += 1; return target.abort(...a); },
        state: (...a) => target.state(...a),
        pointer: (...a) => target.pointer(...a),
        readRecord: (...a) => target.readRecord(...a),
        readProjection: (...a) => target.readProjection(...a),
        receipt: (...a) => { calls.receipt += 1; return target.receipt(...a); },
        journal: (...a) => target.journal(...a),
        dispose: (...a) => target.dispose(...a),
      };
      return { spy, calls };
    };
    const runRule25Recovery = async (
      port: GenerationsPort,
      predecessor: GenerationHandleShape,
      options: Parameters<GenerationsPort['rebase']>[1],
      fence: WriterFence,
      mode: 'continue' | 'abandon',
    ) => {
      const res = await port.rebase(predecessor, options, { fence });
      const tipState = res.outcome === 'rebased' ? res.state : res.tip.state;
      const tipGen = res.outcome === 'rebased' ? res.generation : res.tip.generation;
      const tipHandle = res.outcome === 'rebased' ? res : res.tip.handle;
      if (tipState === 'published' || tipState === 'superseded') {
        const rec = await port.receipt(predecessor.view, tipGen);
        return { action: 'committed' as const, res, receipt: rec };
      }
      if (mode === 'abandon' && tipHandle && (tipState === 'staging' || tipState === 'sealing' || tipState === 'sealed')) {
        try {
          await port.abort(tipHandle, { fence });
          return { action: 'aborted' as const, res };
        } catch (err) {
          if (isStorageError(err) && (err.code === 'invalid-command' || err.code === 'denied')) {
            return { action: 'recover-again' as const, res, error: err };
          }
          throw err;
        }
      }
      return { action: 'other' as const, res };
    };

    const jSpy = makeSpyPort(fresh);
    const jOutcome = await runRule25Recovery(jSpy.spy, predA, { producerGenerationId: 'prod-A' }, f2, 'continue');
    expect(jOutcome.action).toBe('committed');
    assert.equal(jOutcome.res.outcome, 'rebased');
    expect(jOutcome.res.state).toBe('published');
    expect(jOutcome.receipt?.generation).toBe(reb1.generation);
    expect(jSpy.calls.sealStep).toBe(0);
    expect(jSpy.calls.publish).toBe(0);
    expect(jSpy.calls.abort).toBe(0);
    expect(jSpy.calls.begin).toBe(0);
    await publish(fresh, 'v-a', { 'k:next': 'n' }, 'G3', f2);
    await checkRetry('superseded');

    const rOmit = await fresh.rebase(predA, {}, { fence: f2 });
    assert.equal(rOmit.outcome, 'rebased');
    await expectCode(() => fresh.rebase(predA, { producerGenerationId: 'prod-OTHER' }, { fence: f2 }), 'idempotency-conflict', 'B9 (f): producer mismatch');
    await expectCode(() => fresh.rebase(predA, { guardedRecords: ['k:diff'] }, { fence: f2 }), 'idempotency-conflict', 'B9 (b): mismatched options');

    const unboundPred = await g.begin('v-a', undefined, { fence: f1 });
    await publish(g, 'v-a', { 'k:u': 'u' }, 'G4', f1);
    await expectCode(() => g.rebase(unboundPred, { producerGenerationId: 'prod-X' }, { fence: f1 }), 'invalid-command', 'B9 (f): producer on unbound predecessor');

    await expectCode(() => g.stage(predA, { records: { 'k:z': 'z' } }, { fence: f1 }), 'invalid-command', 'B9 (g): stage on retired');
    await expectCode(() => g.sealStep(predA, 1, { fence: f1 }), 'invalid-command', 'B9 (g): sealStep on retired');
    await expectCode(() => g.publish(predA, { metadata: 'x' }, { fence: f1 }), 'invalid-command', 'B9 (g): publish on retired');
    await expectCode(() => g.abort(predA, { fence: f1 }), 'invalid-command', 'B9 (g): abort on retired');

    await publish(g, 'v-b', { 'k:0': '0' }, 'G0', f1);
    const predB = await g.begin('v-b', undefined, { fence: f1 });
    await publish(g, 'v-b', { 'k:1': '1' }, 'G1', f1);
    const rebB = await g.rebase(predB, {}, { fence: f1 });
    assert.equal(rebB.outcome, 'rebased');
    ctx.backend.pruneReport(predB.generation);
    const pruned = await g.rebase(predB, {}, { fence: f2 });
    assert.equal(pruned.outcome, 'retired-unavailable');
    expect(pruned.retiredReason).toBe('report-pruned');
    assert.ok(pruned.tip.handle !== null);
    const writeOnly = (ctx.kernel.bindNew(makeGrant({ operations: ['write'] })) as unknown as ScopedRuntime).generationsExact(CLAIM_GEN);
    await writeOnly.abort(pruned.tip.handle, { fence: f2 });
    await expectCode(() => g.rebase(predB, { guardedRecords: ['k:diff'] }, { fence: f2 }), 'idempotency-conflict', 'B9 (b): mismatched options still idempotency-conflict after prune');

    const afterAbort = await g.rebase(predB, {}, { fence: f2 });
    assert.equal(afterAbort.outcome, 'retired-unavailable');
    expect(afterAbort.tip.state).toBe('aborted');
    await g.dispose('v-b');
    const reclaimed = await g.rebase(predB, {}, { fence: f2 });
    assert.equal(reclaimed.outcome, 'retired-unavailable');
    expect(reclaimed.retiredReason).toBe('successor-reclaimed');
    expect(reclaimed.tip.handle).toBeNull();
    await expectCode(() => g.stage(predB, { records: { 'k:x': '1' } }, { fence: f1 }), 'not-found', 'B9 (g): reclaimed predecessor stage -> not-found');

    await publish(g, 'v-d', { 'k:0': '0' }, 'G0', f1);
    const predD = await g.begin('v-d', undefined, { fence: f1 });
    await publish(g, 'v-d', { 'k:1': '1' }, 'G1', f1);
    const rebD = await g.rebase(predD, {}, { fence: f1 });
    assert.equal(rebD.outcome, 'rebased');
    await g.abort(rebD, { fence: f1 });
    await ctx.backend.disposeGenerationsMandatory(ctx.commitCtx('maintain', { fenceId: 'm', epoch: '1' }), 'v-d');
    const dispD = await g.rebase(predD, {}, { fence: f2 });
    assert.equal(dispD.outcome, 'retired-unavailable');
    expect(dispD.retiredReason).toBe('successor-disposed');

    const privView = 'priv:secret-worktree-alpha';
    await publish(g, privView, { 'k:0': 'secret-payload-xyz' }, 'priv-meta-xyz', f1);
    const predE = await g.begin(privView, { producerGenerationId: 'priv-prod-xyz' }, { fence: f1 });
    await publish(g, privView, { 'k:1': 'secret-1' }, 'priv-meta-1', f1);
    await g.rebase(predE, {}, { fence: f1 });
    await ctx.backend.purgeViewGenerations(ctx.commitCtx('maintain', { fenceId: 'm', epoch: '1' }), privView, 'private');
    const privRec = await g.rebase(predE, { guardedRecords: ['k:totally-different'] }, { fence: f2 });
    assert.equal(privRec.outcome, 'retired-unavailable');
    expect(privRec.retiredReason).toBe('private-disposed');
    expect(privRec.view).toBe(privView);
    expect(ctx.backend.serializedStateContains('secret-worktree-alpha')).toBe(false);
    expect(ctx.backend.serializedStateContains('secret-payload-xyz')).toBe(false);
    expect(ctx.backend.serializedStateContains('priv-prod-xyz')).toBe(false);

    await publish(g, 'v-h', { 'k:0': '0' }, 'G0', f1);
    const predH = await g.begin('v-h', { producerGenerationId: 'prod-H' }, { fence: f1 });
    await publish(g, 'v-h', { 'k:1': '1' }, 'G1', f1);
    const rebH = await g.rebase(predH, {}, { fence: f1 });
    assert.equal(rebH.outcome, 'rebased');
    await sealAllPort(g, rebH, f1);
    await g.publish(rebH, { metadata: 'G2' }, { fence: f1 });
    const hSpy = makeSpyPort(g);
    await expectCode(() => hSpy.spy.abort(rebH, { fence: f1 }), 'invalid-command', 'B9 (h): abort of published successor fails');
    const hRec = await runRule25Recovery(hSpy.spy, predH, {}, f2, 'continue');
    expect(hRec.action).toBe('committed');
    assert.equal(hRec.res.outcome, 'rebased');
    expect(hRec.res.state).toBe('published');
    expect(hSpy.calls.begin).toBe(0);
    expect(hSpy.calls.sealStep).toBe(0);
    expect(hSpy.calls.publish).toBe(0);

    await publish(g, 'v-h2', { 'k:0': '0' }, 'G0', f1);
    const predH2 = await g.begin('v-h2', { producerGenerationId: 'prod-H2' }, { fence: f1 });
    await publish(g, 'v-h2', { 'k:1': '1' }, 'G1', f1);
    await g.rebase(predH2, {}, { fence: f1 });
    ctx.backend.setFenceValidator((_s, fence, op) => {
      if (op !== 'maintain' && fence?.epoch === '1') throw new StorageDeniedError('stale caller fence');
    });
    const h2Spy = makeSpyPort(g);
    const fencedAbandon = await runRule25Recovery(h2Spy.spy, predH2, {}, f1, 'abandon').catch((err) => err);
    assert.ok(isStorageError(fencedAbandon) && fencedAbandon.code === 'denied', 'B9 (h): fenced abort/rebase denied');
    const recoveredH2 = await runRule25Recovery(h2Spy.spy, predH2, {}, f2, 'abandon');
    expect(recoveredH2.action).toBe('aborted');
    expect(h2Spy.calls.begin).toBe(0);
    ctx.backend.setFenceValidator(undefined);

    await publish(g, 'v-k', { 'k:0': '0' }, 'G0', f1);
    const pK = await g.begin('v-k', { producerGenerationId: 'prod-K' }, { fence: f1 });
    await publish(g, 'v-k', { 'k:1': '1' }, 'G1', f1);
    const sK = await g.rebase(pK, {}, { fence: f1 });
    assert.equal(sK.outcome, 'rebased');
    await publish(g, 'v-k', { 'k:2': '2' }, 'G2', f1);
    const s2K = await g.rebase(sK, {}, { fence: f1 });
    assert.equal(s2K.outcome, 'rebased');
    const retryP = await g.rebase(pK, {}, { fence: f2 });
    assert.equal(retryP.outcome, 'retired-unavailable');
    expect(retryP.retiredReason).toBe('successor-rebased');
    expect(retryP.tip.generation).toBe(s2K.generation);
    expect(retryP.tip.steps).toBe(2);
    assert.ok(retryP.tip.handle !== null);
    await sealAllPort(g, retryP.tip.handle, f2);
    await g.publish(retryP.tip.handle, { metadata: 'G3' }, { fence: f2 });
    const retryPAfterPub = await g.rebase(pK, {}, { fence: f2 });
    assert.equal(retryPAfterPub.outcome, 'retired-unavailable');
    expect(retryPAfterPub.tip.state).toBe('published');
    expect(retryPAfterPub.tip.binding).toBe('consumed');

    const pL = await g.begin('v-l', { producerGenerationId: 'prod-L' }, { fence: f1 });
    await expectCode(() => g.begin('v-l', { producerGenerationId: 'prod-L' }, { fence: f1 }), 'idempotency-conflict', 'B9 (l): active producer conflict');
    await g.abort(pL, { fence: f1 });
    const pL2 = await g.begin('v-l', { producerGenerationId: 'prod-L' }, { fence: f1 });
    expect(pL2.generation).not.toBe(pL.generation);
    await sealAllPort(g, pL2, f1);
    await g.publish(pL2, { metadata: 'L-pub' }, { fence: f1 });
    await expectCode(() => g.begin('v-l', { producerGenerationId: 'prod-L' }, { fence: f1 }), 'idempotency-conflict', 'B9 (l): consumed producer conflict');

    await publish(g, 'v-m', { 'k:0': '0' }, 'G0', f1);
    const pM = await g.begin('v-m', { producerGenerationId: 'prod-M' }, { fence: f1 });
    await publish(g, 'v-m', { 'k:1': '1' }, 'G1', f1);
    await g.rebase(pM, {}, { fence: f1 });
    await ctx.backend.purgeViewGenerations(ctx.commitCtx('maintain', { fenceId: 'm', epoch: '1' }), 'v-m', 'committed');
    await expectCode(() => g.rebase(pM, { guardedRecords: ['k:wrong'] }, { fence: f2 }), 'idempotency-conflict', 'B9 (m): committed purge still compares digest');
    const recM = await g.rebase(pM, {}, { fence: f2 });
    assert.equal(recM.outcome, 'retired-unavailable');
    expect(recM.retiredReason).toBe('successor-disposed');
    expect(recM.tip.retirement).toEqual({ kind: 'purged' });
    expect(recM.tip.binding).toBe('released');
  });

  it('B9 (i): supports null-sentinel lineage up to 64 hops and rejects 65 cleanly', async () => {
    const ctx = createSqliteIndexedFixture();
    const g = ctx.bound.generationsExact(CLAIM_GEN);
    const h64 = await g.begin('v-64');
    const h65 = await g.begin('v-64');
    for (let i = 1; i <= 64; i++) {
      const p = await g.begin('v-64');
      await g.stage(p, { records: { [`k:${i}`]: String(i) } });
      await sealAllPort(g, p);
      await g.publish(p, { metadata: `G${i}` });
    }
    const ok64 = await g.rebase(h64);
    assert.equal(ok64.outcome, 'rebased');
    expect(ok64.advancedSteps).toBe(64);

    const p65 = await g.begin('v-64');
    await g.stage(p65, { records: { 'k:65': '65' } });
    await sealAllPort(g, p65);
    await g.publish(p65, { metadata: 'G65' });
    await expectCode(() => g.rebase(h65), 'invalid-command', '65 hops rejected');
    expect(await g.state('v-64', h65.generation)).toBe('staging');
  }, 60_000);

  it('B10 (i, ii, iii, iv): payload-redundant closure carried, genuine intersection evicts whole closure, already-published membership elided, byte conflict fails', async () => {
    const b10Desc: GenerationDescriptorConfig = {
      recordRules: [
        { prefix: 'commit:', mutability: 'immutable-canonical', dependentMemberships: ['m:commit:'], dependentProjections: ['p:summary:'] },
      ],
      membershipRules: [{ prefix: 'm:commit:', allowRemoval: false }],
      projectionRules: [{ prefix: 'p:summary:', allowTombstone: false }],
      relationshipRules: [{ relationshipType: 'parent', mutability: 'immutable-canonical' }],
      privateViewPrefixes: [],
      observationDomains: [],
      allowMutableProjectionTombstones: false,
    };

    const c1 = createSqliteIndexedFixture({ generation: { descriptor: b10Desc } });
    const g1 = c1.bound.generationsExact(CLAIM_GEN);
    const seed1 = await g1.begin('v-1');
    await g1.stage(seed1, { records: { 'commit:W': 'body-W' } });
    await sealAllPort(g1, seed1);
    await g1.publish(seed1, { metadata: 'G0' });

    const hist1 = await g1.begin('v-1');
    await g1.stage(hist1, {
      records: { 'commit:X': 'body-X' },
      memberships: { 'm:commit:X': true },
      relationships: [{ kind: 'add', relation: 'parent', from: 'commit:X', to: 'commit:W' }],
      projections: { 'p:summary:X': 'sum-X' },
    });
    const hot1 = await g1.begin('v-1');
    await g1.stage(hot1, { records: { 'commit:X': 'body-X' } });
    await sealAllPort(g1, hot1);
    await g1.publish(hot1, { metadata: 'G1' });

    const reb1 = await g1.rebase(hist1);
    assert.equal(reb1.outcome, 'rebased');
    expect(reb1.droppedRecords).toEqual([]);
    expect(reb1.droppedMemberships).toEqual([]);
    expect(reb1.droppedProjections).toEqual([]);
    expect(c1.backend.stagedRecordKeys(reb1.generation)).not.toContain('commit:X');
    await sealAllPort(g1, reb1);
    await g1.publish(reb1, { metadata: 'G2' });
    expect(await g1.readRecord('v-1', 'commit:X')).toBe('body-X');
    expect(await g1.readProjection('v-1', 'p:summary:X')).toBe('sum-X');

    const c2 = createSqliteIndexedFixture({ generation: { descriptor: b10Desc } });
    const g2 = c2.bound.generationsExact(CLAIM_GEN);
    const seed2 = await g2.begin('v-2');
    await g2.stage(seed2, { records: { 'commit:W': 'body-W' } });
    await sealAllPort(g2, seed2);
    await g2.publish(seed2, { metadata: 'G0' });

    const hist2 = await g2.begin('v-2');
    await g2.stage(hist2, {
      records: { 'commit:X': 'body-X' },
      memberships: { 'm:commit:X': true },
      relationships: [{ kind: 'add', relation: 'parent', from: 'commit:X', to: 'commit:W' }],
      projections: { 'p:summary:X': 'sum-X-hist' },
    });
    const hot2 = await g2.begin('v-2');
    await g2.stage(hot2, { records: { 'commit:X': 'body-X' }, projections: { 'p:summary:X': 'sum-X-hot' } });
    await sealAllPort(g2, hot2);
    await g2.publish(hot2, { metadata: 'G1' });

    const reb2 = await g2.rebase(hist2);
    assert.equal(reb2.outcome, 'rebased');
    expect(reb2.droppedRecords).toEqual(['commit:X']);
    expect(reb2.droppedMemberships).toEqual(['m:commit:X']);
    expect(reb2.droppedProjections).toEqual(['p:summary:X']);
    expect(c2.backend.hasCanonicalRecord('commit:X')).toBe('body-X');

    const c3 = createSqliteIndexedFixture({ generation: { descriptor: b10Desc } });
    const g3 = c3.bound.generationsExact(CLAIM_GEN);
    const seed3 = await g3.begin('v-3');
    await g3.stage(seed3, { records: { 'commit:W': 'body-W' } });
    await sealAllPort(g3, seed3);
    await g3.publish(seed3, { metadata: 'G0' });

    const hist3 = await g3.begin('v-3');
    await g3.stage(hist3, {
      records: { 'commit:X': 'body-X' },
      memberships: { 'm:commit:X': true },
      projections: { 'p:summary:X': 'sum-X' },
    });
    const hot3 = await g3.begin('v-3');
    await g3.stage(hot3, { records: { 'commit:X': 'body-X' }, memberships: { 'm:commit:X': true } });
    await sealAllPort(g3, hot3);
    await g3.publish(hot3, { metadata: 'G1' });

    const reb3 = await g3.rebase(hist3);
    assert.equal(reb3.outcome, 'rebased');
    expect(reb3.droppedRecords).toEqual([]);
    expect(reb3.droppedMemberships).toEqual([]);
    expect(reb3.droppedProjections).toEqual([]);
    await sealAllPort(g3, reb3);
    await g3.publish(reb3, { metadata: 'G2' });
    expect(await g3.readProjection('v-3', 'p:summary:X')).toBe('sum-X');

    const c4 = createSqliteIndexedFixture({ generation: { descriptor: b10Desc } });
    const g4 = c4.bound.generationsExact(CLAIM_GEN);
    const hist4 = await g4.begin('v-4');
    await g4.stage(hist4, { records: { 'commit:X': 'bytes-A' } });
    const hot4 = await g4.begin('v-4');
    await g4.stage(hot4, { records: { 'commit:X': 'bytes-B' } });
    await sealAllPort(g4, hot4);
    await g4.publish(hot4, { metadata: 'G1' });
    await expectCode(() => g4.rebase(hist4), 'idempotency-conflict', 'B10 (iv): different canonical bytes -> idempotency-conflict');
  });

  it('B11 & CTD-1: enforces v2 authorization precedence, integrity vs not-retained, reopening, and v1/v2 isolation', async () => {
    const ctx = createSqliteIndexedFixture({ separateBackendClock: true });
    const gen = ctx.bound.generationsExact(CLAIM_GEN);
    const v1 = ctx.bound.leasedSnapshotsV1();
    const v2 = ctx.bound.leasedSnapshotsV2(CLAIM_V2);

    const g0 = await gen.begin('v-1');
    await gen.stage(g0, { records: { k: 'v0' } });
    await sealAllPort(gen, g0);
    await gen.publish(g0, { metadata: 'G0' });

    const pinV2 = await v2.pin(['v-1', 'v-empty'], 10_000);
    expect(pinV2.generations).toEqual({ 'v-1': g0.generation, 'v-empty': null });
    expect(await v2.readPinned(pinV2, 'v-1', 'k')).toBe('v0');
    expect(await v2.readPinned(pinV2, 'v-empty', 'k')).toBeNull();
    await expectCode(() => v2.readPinned(pinV2, 'v-unpinned', 'k'), 'invalid-command', 'unpinned view -> invalid-command');

    const pinV1 = await v1.pin(['v-1'], 10_000);
    await expectCode(() => v1.readPinned({ pin: pinV2.pin, generations: pinV2.generations, expiresAt: pinV2.expiresAt }, 'v-1', 'k'), 'not-found', 'CTD-1: v1 rejects v2 pin');
    await expectDeniedNoReason(() => v2.readPinned({ ...pinV2, pin: pinV1.pin }, 'v-1', 'k'), 'CTD-1: v2 rejects v1 pin with reason undefined');

    await expectDeniedNoReason(() => v2.readPinned({ ...pinV2, pin: 'pin-forged' }, 'v-1', 'k'), 'forged pin');
    await expectDeniedNoReason(() => v2.readPinned({ ...pinV2, storeIncarnation: 'wrong-inc' }, 'v-1', 'k'), 'wrong incarnation pin');
    await expectDeniedNoReason(() => v2.release({ ...pinV2, pin: 'pin-forged' }), 'forged release discloses nothing');
    const otherScopeBound = ctx.kernel.bindNew(makeGrant({ scope: { tenantId: 'other-t', workspaceId: 'other-w' } })) as unknown as ScopedRuntime;
    await expectDeniedNoReason(() => otherScopeBound.leasedSnapshotsV2(CLAIM_V2).readPinned(pinV2, 'v-1', 'k'), 'foreign scope pin');
    await expectDeniedNoReason(
      () => otherScopeBound.leasedSnapshotsV2(CLAIM_V2).pin(['v-1', 'v-empty'], 10_000, { reopenBoundary: pinV2.boundaryToken }),
      'foreign scope reopen token',
    );
    await expectDeniedNoReason(() => v2.pin(['v-1', 'v-empty'], 10_000, { reopenBoundary: { token: 'bdt-forged' } }), 'forged reopen token');
    await expectDeniedNoReason(() => v2.pin(['v-1'], 10_000, { reopenBoundary: pinV2.boundaryToken }), 'view-set mismatch on reopen');

    const unpub = await gen.begin('v-1');
    const unpubTok = ctx.backend.plantBoundaryTokenForTest(
      ctx.kernel.moduleId, ctx.kernel.incarnation, ctx.bound.scope, ['v-1'], { 'v-1': unpub.generation }, {}, ctx.backendNowIso(),
    );
    await expectDeniedNoReason(() => v2.pin(['v-1'], 10_000, { reopenBoundary: { token: unpubTok } }), 'unpublished generation token refused');
    const badNullTok = ctx.backend.plantBoundaryTokenForTest(
      ctx.kernel.moduleId, ctx.kernel.incarnation, ctx.bound.scope, ['v-1'], { 'v-1': null }, { 'v-1': false }, ctx.backendNowIso(),
    );
    await expectDeniedNoReason(() => v2.pin(['v-1'], 10_000, { reopenBoundary: { token: badNullTok } }), 'unauthenticated null token refused');

    ctx.backend.setViewBarrier('v-1', true);
    await expectDeniedNoReason(() => v2.readPinned(pinV2, 'v-1', 'k'), 'barrier beats lifecycle');
    ctx.backend.setViewBarrier('v-1', false);

    ctx.advanceKernel(20_000);
    expect(await v2.readPinned(pinV2, 'v-1', 'k')).toBe('v0');
    ctx.advanceBackend(10_000);
    await expectReason(() => v2.readPinned(pinV2, 'v-1', 'k'), 'expired', 'v2 expired by backend clock');
    await v2.release(pinV2);
    await v2.release(pinV2);
    await expectReason(() => v2.readPinned(pinV2, 'v-1', 'k'), 'released', 'released wins over expired');

    const reopened = await v2.pin(['v-1', 'v-empty'], 10_000, { reopenBoundary: pinV2.boundaryToken });
    expect(await v2.readPinned(reopened, 'v-1', 'k')).toBe('v0');
    expect(await v2.readPinned(reopened, 'v-empty', 'k')).toBeNull();

    ctx.backend.corruptGeneration(g0.generation);
    try {
      await v2.readPinned(reopened, 'v-1', 'k');
      assert.fail('expected operational integrity error on corrupt retained generation');
    } catch (err) {
      assert.ok(err instanceof Error);
      assert.equal(isStorageError(err), false, 'corruption must not be a StorageError');
      assert.equal(err instanceof StorageDeniedError, false);
    }

    const g1 = await gen.begin('v-2');
    await gen.stage(g1, { records: { x: '1' } });
    await sealAllPort(gen, g1);
    await gen.publish(g1, { metadata: 'G1' });
    const pDisp = await v2.pin(['v-2'], 10_000);
    const g2 = await gen.begin('v-2');
    await gen.stage(g2, { records: { x: '2' } });
    await sealAllPort(gen, g2);
    await gen.publish(g2, { metadata: 'G2' });
    await ctx.backend.disposeGenerationsMandatory(ctx.commitCtx('maintain'), 'v-2');
    await expectReason(() => v2.readPinned(pDisp, 'v-2', 'x'), 'not-retained', 'v2 disposed -> not-retained');
  });

  it('R6-N11, R6-N06 & M8: leasePolicyV2 bounds & horizon, legacy pin row without profile, and rebase maxima/budgets', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-sqlite-k5b2-r6-'));
    try {
      for (const badPolicy of [
        { maxPinTtlMs: 0, pinMetadataRetentionMs: 1_000 },
        { maxPinTtlMs: 604_800_001, pinMetadataRetentionMs: 604_800_001 },
        { maxPinTtlMs: 10_000, pinMetadataRetentionMs: 5_000 },
        { maxPinTtlMs: 10_000, pinMetadataRetentionMs: 2_592_000_001 },
      ]) {
        expectSyncCode(
          () => createSqliteKernel({
            path: join(dir, `bad-${badPolicy.maxPinTtlMs}-${badPolicy.pinMetadataRetentionMs}.db`),
            moduleId: 'engram-live',
            durable: { generations: { leasePolicyV2: badPolicy } },
          }),
          'invalid-command',
          `invalid leasePolicyV2 ${JSON.stringify(badPolicy)}`,
        );
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    const ctx = createSqliteIndexedFixture({
      backendOptions: { leasePolicyV2: { maxPinTtlMs: 10_000, pinMetadataRetentionMs: 20_000 } },
    });
    const v2 = ctx.bound.leasedSnapshotsV2(CLAIM_V2);
    const maxPin = await v2.pin(['v-h'], 10_000);
    await expectCode(() => v2.pin(['v-h'], 10_001), 'invalid-command', 'ttlMs > maxPinTtlMs rejected');
    ctx.advanceBoth(15_000);
    await v2.release(maxPin);
    await expectReason(() => v2.readPinned(maxPin, 'v-h', 'k'), 'released', 'before horizon: released');
    ctx.advanceBoth(15_000);
    await expectDeniedNoReason(() => v2.readPinned(maxPin, 'v-h', 'k'), 'at horizon: denied with undefined reason');
    await expectDeniedNoReason(() => v2.pin(['v-h'], 5_000, { reopenBoundary: maxPin.boundaryToken }), 'at horizon: token denied');
    expect(ctx.backend.reclaimExpiredV2Metadata(ctx.nowIso())).toBeGreaterThanOrEqual(1);

    const gen = ctx.bound.generationsExact(CLAIM_GEN);
    const h0 = await gen.begin('v-leg');
    await gen.stage(h0, { records: { k: 'leg-val' } });
    await sealAllPort(gen, h0);
    await gen.publish(h0, { metadata: 'G0' });
    ctx.backend.insertLegacyPinRow(ctx.kernel.moduleId, ctx.kernel.incarnation, ctx.bound.scope, 'pin-legacy-1', {
      generations: { 'v-leg': h0.generation },
      expiresAt: '2099-01-01T00:00:00.000Z',
      released: false,
    });
    const v1 = ctx.bound.leasedSnapshotsV1();
    expect(await v1.readPinned({ pin: 'pin-legacy-1', generations: { 'v-leg': h0.generation }, expiresAt: '2099-01-01T00:00:00.000Z' }, 'v-leg', 'k')).toBe('leg-val');
    await expectDeniedNoReason(
      () =>
        v2.readPinned(
          {
            profile: 'leased-snapshots-v2',
            pin: 'pin-legacy-1',
            storeIncarnation: ctx.kernel.incarnation,
            generations: { 'v-leg': h0.generation },
            expiresAt: '2099-01-01T00:00:00.000Z',
            boundaryToken: { token: 'bdt-none' },
          },
          'v-leg',
          'k',
        ),
      'R6-N06: legacy pin row denied with undefined reason on v2',
    );

    const m8EdgeCtx = createSqliteIndexedFixture({
      backendOptions: { rebaseMaxima: { ...DEFAULT_REBASE_BACKEND_MAXIMA, maxDependencyEdges: 3 } },
    });
    const gEdge = m8EdgeCtx.bound.generationsExact(CLAIM_GEN);
    const predEdge = await gEdge.begin('v-m8-edge');
    await gEdge.stage(predEdge, { records: { a: '1', b: '2' } });
    const hotEdge = await gEdge.begin('v-m8-edge');
    await gEdge.stage(hotEdge, { records: { h: '1' } });
    await sealAllPort(gEdge, hotEdge);
    await gEdge.publish(hotEdge, { metadata: 'H' });
    await expectCode(() => gEdge.rebase(predEdge, {}, { workBudget: { maxDependencyEdges: 4 } }), 'invalid-command', 'M8: workBudget cannot exceed backend maxima');
    const twoEdgeOpts = {
      coupledGroups: [[
        { kind: 'record' as const, key: 'a' },
        { kind: 'record' as const, key: 'b' },
        { kind: 'record' as const, key: 'c' },
      ]],
    };
    try {
      await gEdge.rebase(predEdge, twoEdgeOpts, { workBudget: { maxDependencyEdges: 1 } });
      assert.fail('M8: expected maxDependencyEdges capacity-exceeded');
    } catch (err) {
      assert.ok(isStorageError(err) && err.code === 'capacity-exceeded');
      expect(err.message).toMatch(/maxDependencyEdges/);
    }
    expect(await gEdge.state('v-m8-edge', predEdge.generation)).toBe('staging');
    expect((await gEdge.rebase(predEdge, twoEdgeOpts, { workBudget: { maxDependencyEdges: 2 } })).outcome).toBe('rebased');

    const m8InputCtx = createSqliteIndexedFixture();
    const gInput = m8InputCtx.bound.generationsExact(CLAIM_GEN);
    const predInput = await gInput.begin('v-m8-in');
    await gInput.stage(predInput, { records: { a: '1' } });
    const hotInput = await gInput.begin('v-m8-in');
    await gInput.stage(hotInput, { records: { h: '1' } });
    await sealAllPort(gInput, hotInput);
    await gInput.publish(hotInput, { metadata: 'H' });
    const bigOpts = { guardedRecords: ['g1', 'g2', 'g3', 'g4', 'g5', 'g6', 'g7', 'g8'] };
    try {
      await gInput.rebase(predInput, bigOpts, { workBudget: { maxInputBytes: 20 } });
      assert.fail('M8: expected maxInputBytes capacity-exceeded');
    } catch (err) {
      assert.ok(isStorageError(err) && err.code === 'capacity-exceeded');
      expect(err.message).toMatch(/maxInputBytes/);
    }
    expect(await gInput.state('v-m8-in', predInput.generation)).toBe('staging');
    expect((await gInput.rebase(predInput, bigOpts, { workBudget: { maxInputBytes: 1024 } })).outcome).toBe('rebased');

    const m8KeyCtx = createSqliteIndexedFixture();
    const gKey = m8KeyCtx.bound.generationsExact(CLAIM_GEN);
    const predKey = await gKey.begin('v-m8-key');
    await gKey.stage(predKey, { records: { a: '1' } });
    const hotKey = await gKey.begin('v-m8-key');
    await gKey.stage(hotKey, { records: { h: '1' } });
    await sealAllPort(gKey, hotKey);
    await gKey.publish(hotKey, { metadata: 'H' });
    try {
      await gKey.rebase(predKey, { guardedRecords: ['k'.repeat(40)] }, { workBudget: { maxKeyBytes: 16 } });
      assert.fail('M8: expected maxKeyBytes capacity-exceeded');
    } catch (err) {
      assert.ok(isStorageError(err) && err.code === 'capacity-exceeded');
      expect(err.message).toMatch(/maxKeyBytes/);
    }
    expect(await gKey.state('v-m8-key', predKey.generation)).toBe('staging');
    expect((await gKey.rebase(predKey, { guardedRecords: ['k'.repeat(16)] }, { workBudget: { maxKeyBytes: 16 } })).outcome).toBe('rebased');

    const m8RowsCtx = createSqliteIndexedFixture();
    const gRows = m8RowsCtx.bound.generationsExact(CLAIM_GEN);
    const predRows = await gRows.begin('v-m8-rows');
    await gRows.stage(predRows, { records: { a: '1' } });
    const hotRows = await gRows.begin('v-m8-rows');
    await gRows.stage(hotRows, { records: { h1: '1', h2: '2', h3: '3' } });
    await sealAllPort(gRows, hotRows);
    await gRows.publish(hotRows, { metadata: 'H' });
    try {
      await gRows.rebase(predRows, {}, { workBudget: { maxExaminedRows: 2 } });
      assert.fail('M8: expected maxExaminedRows capacity-exceeded');
    } catch (err) {
      assert.ok(isStorageError(err) && err.code === 'capacity-exceeded');
      expect(err.message).toMatch(/maxExaminedRows/);
    }
    expect(await gRows.state('v-m8-rows', predRows.generation)).toBe('staging');
    expect((await gRows.rebase(predRows, {}, { workBudget: { maxExaminedRows: 3 } })).outcome).toBe('rebased');

    const m8ExBytesCtx = createSqliteIndexedFixture();
    const gExBytes = m8ExBytesCtx.bound.generationsExact(CLAIM_GEN);
    const predExBytes = await gExBytes.begin('v-m8-exb');
    await gExBytes.stage(predExBytes, { records: { a: '1' } });
    const hotExBytes = await gExBytes.begin('v-m8-exb');
    await gExBytes.stage(hotExBytes, { records: { h: 'z'.repeat(300) } });
    await sealAllPort(gExBytes, hotExBytes);
    await gExBytes.publish(hotExBytes, { metadata: 'H' });
    try {
      await gExBytes.rebase(predExBytes, {}, { workBudget: { maxExaminedBytes: 100 } });
      assert.fail('M8: expected maxExaminedBytes capacity-exceeded');
    } catch (err) {
      assert.ok(isStorageError(err) && err.code === 'capacity-exceeded');
      expect(err.message).toMatch(/maxExaminedBytes/);
    }
    expect(await gExBytes.state('v-m8-exb', predExBytes.generation)).toBe('staging');
    expect((await gExBytes.rebase(predExBytes, {}, { workBudget: { maxExaminedBytes: 1024 } })).outcome).toBe('rebased');
  });

  it('M8 (comparison, output, duration): enforces remaining rebase maxima cleanly on SQLite', async () => {
    const m8CmpCtx = createSqliteIndexedFixture({
      generation: {
        descriptor: {
          recordRules: [{ prefix: 'commit:', mutability: 'immutable-canonical' }],
          privateViewPrefixes: [],
          observationDomains: [],
          allowMutableProjectionTombstones: false,
        },
      },
    });
    const gCmp = m8CmpCtx.bound.generationsExact(CLAIM_GEN);
    const predCmp = await gCmp.begin('v-m8-cmp');
    await gCmp.stage(predCmp, { records: { 'commit:big': 'c'.repeat(200) } });
    const hotCmp = await gCmp.begin('v-m8-cmp');
    await gCmp.stage(hotCmp, { records: { 'commit:big': 'c'.repeat(200) } });
    await sealAllPort(gCmp, hotCmp);
    await gCmp.publish(hotCmp, { metadata: 'H' });
    try {
      await gCmp.rebase(predCmp, {}, { workBudget: { maxComparisonBytes: 100 } });
      assert.fail('M8: expected maxComparisonBytes capacity-exceeded');
    } catch (err) {
      assert.ok(isStorageError(err) && err.code === 'capacity-exceeded');
      expect(err.message).toMatch(/maxComparisonBytes/);
    }
    expect(await gCmp.state('v-m8-cmp', predCmp.generation)).toBe('staging');
    expect((await gCmp.rebase(predCmp, {}, { workBudget: { maxComparisonBytes: 1024 } })).outcome).toBe('rebased');

    const m8OutCtx = createSqliteIndexedFixture({
      backendOptions: { rebaseMaxima: { ...DEFAULT_REBASE_BACKEND_MAXIMA, maxOutputBytes: 256 } },
    });
    const gOut = m8OutCtx.bound.generationsExact(CLAIM_GEN);
    const predOut = await gOut.begin('v-m8-out');
    await gOut.stage(predOut, { records: { a: 'x'.repeat(200), b: 'y'.repeat(200) } });
    const hotOut = await gOut.begin('v-m8-out');
    await gOut.stage(hotOut, { records: { h: '1' } });
    await sealAllPort(gOut, hotOut);
    await gOut.publish(hotOut, { metadata: 'H' });
    try {
      await gOut.rebase(predOut);
      assert.fail('M8: expected maxOutputBytes capacity-exceeded');
    } catch (err) {
      assert.ok(isStorageError(err) && err.code === 'capacity-exceeded');
      expect(err.message).toMatch(/maxOutputBytes/);
    }
    expect(await gOut.state('v-m8-out', predOut.generation)).toBe('staging');

    const m8DurCtx = createSqliteIndexedFixture();
    const gDur = m8DurCtx.bound.generationsExact(CLAIM_GEN);
    const predDur = await gDur.begin('v-m8-dur');
    await gDur.stage(predDur, { records: { a: '1' } });
    const hotDur = await gDur.begin('v-m8-dur');
    await gDur.stage(hotDur, { records: { h: '1' } });
    await sealAllPort(gDur, hotDur);
    await gDur.publish(hotDur, { metadata: 'H' });
    m8DurCtx.backend.setCommitDelayHook(() => {
      m8DurCtx.advanceBoth(20);
    });
    try {
      await gDur.rebase(predDur, {}, { workBudget: { maxTransactionDurationMs: 5 } });
      assert.fail('M8: expected maxTransactionDurationMs capacity-exceeded');
    } catch (err) {
      assert.ok(isStorageError(err) && err.code === 'capacity-exceeded');
      expect(err.message).toMatch(/maxTransactionDurationMs/);
    }
    expect(await gDur.state('v-m8-dur', predDur.generation)).toBe('staging');
    m8DurCtx.backend.setCommitDelayHook(undefined);
    expect((await gDur.rebase(predDur, {}, { workBudget: { maxTransactionDurationMs: 500 } })).outcome).toBe('rebased');

    expect(isStorageDeniedReason('expired')).toBe(true);
    expect(isStorageDeniedReason(undefined)).toBe(false);
  });

  it('Finding 1: serializes concurrent CAS publications, pin/disposal races, and release/publish races', async () => {
    const ctx = createSqliteIndexedFixture();
    const g = ctx.bound.generationsExact(CLAIM_GEN);
    const v2 = ctx.bound.leasedSnapshotsV2(CLAIM_V2);

    const g0 = await g.begin('v-conc');
    await g.stage(g0, { records: { base: '0' } });
    await sealAllPort(g, g0);
    await g.publish(g0, { metadata: 'G0' });

    const h1 = await g.begin('v-conc');
    const h2 = await g.begin('v-conc');
    await g.stage(h1, { records: { winner: 'h1' } });
    await g.stage(h2, { records: { winner: 'h2' } });
    await sealAllPort(g, h1);
    await sealAllPort(g, h2);

    const casResults = await Promise.allSettled([g.publish(h1, { metadata: 'G1-a' }), g.publish(h2, { metadata: 'G1-b' })]);
    expect(casResults.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = casResults.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(rejected).toHaveLength(1);
    assert.ok(isStorageError(rejected[0]!.reason) && rejected[0]!.reason.code === 'cas-conflict');
    expect((await g.pointer('v-conc')).version).toBe(2);
    expect((await g.journal('v-conc')).length).toBe(2);

    const g1 = await g.begin('v-pin-race');
    await g.stage(g1, { records: { k: 'v0' } });
    await sealAllPort(g, g1);
    await g.publish(g1, { metadata: 'R0' });
    const pin0 = await v2.pin(['v-pin-race'], 60_000);
    const g2 = await g.begin('v-pin-race');
    await g.stage(g2, { records: { k: 'v1' } });
    await sealAllPort(g, g2);
    await g.publish(g2, { metadata: 'R1' });
    await v2.release(pin0);

    const [reopenRes, disposeRes] = await Promise.allSettled([
      v2.pin(['v-pin-race'], 60_000, { reopenBoundary: pin0.boundaryToken }),
      g.dispose('v-pin-race'),
    ]);
    assert.equal(disposeRes.status, 'fulfilled');
    const disposedIds = disposeRes.value;
    if (reopenRes.status === 'fulfilled') {
      expect(disposedIds).not.toContain(g1.generation);
      expect(await v2.readPinned(reopenRes.value, 'v-pin-race', 'k')).toBe('v0');
    } else {
      assert.ok(isStorageError(reopenRes.reason) && reopenRes.reason.code === 'denied');
      expect((reopenRes.reason as StorageDeniedError).reason).toBe('not-retained');
      expect(disposedIds).toContain(g1.generation);
    }

    const pubBase = await g.begin('v-rel-pub');
    await g.stage(pubBase, { records: { k: 'old' } });
    await sealAllPort(g, pubBase);
    await g.publish(pubBase, { metadata: 'P0' });
    const livePin = await v2.pin(['v-rel-pub'], 60_000);
    const nextGen = await g.begin('v-rel-pub');
    await g.stage(nextGen, { records: { k: 'new' } });
    await sealAllPort(g, nextGen);

    await Promise.all([v2.release(livePin), g.publish(nextGen, { metadata: 'P1' })]);
    expect((await g.pointer('v-rel-pub')).generation).toBe(nextGen.generation);
    expect(await g.readRecord('v-rel-pub', 'k')).toBe('new');
    await expectReason(() => v2.readPinned(livePin, 'v-rel-pub', 'k'), 'released', 'pin release persisted alongside publish');
  });

  it('Finding 2: enforces Rule 1.1 and §8.3 authorization at the linearization point (barriers, authorityBinding, stale fences, binding revisions)', async () => {
    let expectedBindingRevision = 1;
    let currentFenceEpoch = '1';
    const activeMaintFence: WriterFence = { fenceId: 'maint-1', epoch: '1' };

    const ctx = createSqliteIndexedFixture({
      durableLifecycle: true,
      authority: {
        attest: (grant) => {
          const ma = grant.moduleAuthority as { readonly bindingRevision?: number } | null;
          if (ma?.bindingRevision !== undefined && ma.bindingRevision !== expectedBindingRevision) {
            throw new StorageDeniedError('stale L6a binding revision');
          }
        },
      },
      generation: {
        fencing: 'required',
        maintenance: { maintenanceFence: () => activeMaintFence },
      },
    });
    ctx.backend.setFenceValidator((_s, fence, op) => {
      if (!fence) throw new StorageDeniedError('missing fence');
      if (op !== 'maintain' && fence.epoch !== currentFenceEpoch) {
        throw new StorageDeniedError('stale coordinator fence');
      }
    });

    const triangleRev1 = {
      declarationId: 'decl:live-1',
      cloneId: 'clone:1',
      worktreeId: 'wt:1',
      declarationRevision: 1,
      bindingRevision: 1,
      serverWorkspaceId: 'sw-1',
      serverIssuer: 'si-1',
    };
    const triangleRev2 = { ...triangleRev1, bindingRevision: 2 };
    const grantRev1 = makeGrant({ moduleAuthority: triangleRev1 });
    const grantRev1Renewed = makeGrant({ moduleAuthority: triangleRev1 });
    const grantRev2 = makeGrant({ moduleAuthority: triangleRev2 });

    const b1 = ctx.kernel.bindNew(grantRev1) as unknown as ScopedRuntime;
    const b1Renewed = ctx.kernel.bindNew(grantRev1Renewed) as unknown as ScopedRuntime;
    const g1 = b1.generationsExact(CLAIM_GEN);
    const v1Port = b1.leasedSnapshotsV1();
    const v2Port = b1.leasedSnapshotsV2(CLAIM_V2);
    const v2Renewed = b1Renewed.leasedSnapshotsV2(CLAIM_V2);
    const f1: WriterFence = { fenceId: 'w-1', epoch: '1' };
    ctx.kernel.provisionFence(ctx.bound.scope, grantRev1.principalId, f1);

    const h0 = await g1.begin('v-auth', undefined, { fence: f1 });
    await g1.stage(h0, { records: { k: 'v0' } }, { fence: f1 });
    await sealAllPort(g1, h0, f1);
    await g1.publish(h0, { metadata: 'G0' }, { fence: f1 });
    const pinV2 = await v2Port.pin(['v-auth'], 60_000);

    // Barrier blocks BOTH mutations and reads/pins
    ctx.backend.setViewBarrier('v-auth', true);
    await expectDeniedNoReason(() => g1.begin('v-auth', undefined, { fence: f1 }), 'barrier denies begin');
    await expectDeniedNoReason(() => g1.readRecord('v-auth', 'k'), 'barrier denies readRecord');
    await expectDeniedNoReason(() => g1.pointer('v-auth'), 'barrier denies pointer');
    await expectDeniedNoReason(() => v1Port.pin(['v-auth'], 10_000), 'barrier denies v1 pin');
    await expectDeniedNoReason(() => g1.dispose('v-auth'), 'barrier denies dispose');
    ctx.backend.setViewBarrier('v-auth', false);

    // Authority binding
    expect(await v2Renewed.readPinned(pinV2, 'v-auth', 'k')).toBe('v0');
    const reopenedSame = await v2Renewed.pin(['v-auth'], 60_000, { reopenBoundary: pinV2.boundaryToken });
    expect(await v2Renewed.readPinned(reopenedSame, 'v-auth', 'k')).toBe('v0');

    expectedBindingRevision = 2;
    const b2 = ctx.kernel.bindNew(grantRev2) as unknown as ScopedRuntime;
    const v2Rev2 = b2.leasedSnapshotsV2(CLAIM_V2);
    await expectDeniedNoReason(() => g1.begin('v-auth', undefined, { fence: f1 }), 'stale L6a binding revision denies begin');
    await expectDeniedNoReason(() => g1.readRecord('v-auth', 'k'), 'stale L6a binding revision denies readRecord');
    await expectDeniedNoReason(() => v2Rev2.readPinned(pinV2, 'v-auth', 'k'), 'mismatched authorityBinding denies readPinnedV2');
    await expectDeniedNoReason(() => v2Rev2.pin(['v-auth'], 60_000, { reopenBoundary: pinV2.boundaryToken }), 'mismatched authorityBinding denies reopenBoundary');
    await expectDeniedNoReason(() => v2Rev2.release(pinV2), 'mismatched authorityBinding denies releasePinV2');

    const g2 = b2.generationsExact(CLAIM_GEN);
    currentFenceEpoch = '2';
    ctx.kernel.rotateFence(ctx.bound.scope, { fenceId: 'w-1', epoch: '2' });
    await expectDeniedNoReason(() => g2.begin('v-auth', undefined, { fence: f1 }), 'stale caller fence denied');
    const f2: WriterFence = { fenceId: 'w-1', epoch: '2' };
    const hGood = await g2.begin('v-auth', undefined, { fence: f2 });
    await g2.stage(hGood, { records: { k: 'v-race' } }, { fence: f2 });
    await sealAllPort(g2, hGood, f2);

    // Queued linearization-point race: barrier activated while op2 waits behind op1
    let flipOnFirstCommit = true;
    ctx.backend.setPreCommitHook(() => {
      if (flipOnFirstCommit) {
        flipOnFirstCommit = false;
        ctx.backend.setViewBarrier('v-auth', true);
      }
    });
    const [op1Res, op2Res] = await Promise.allSettled([
      g2.begin('v-other', undefined, { fence: f2 }),
      g2.publish(hGood, { metadata: 'should-be-blocked-at-linearization' }, { fence: f2 }),
    ]);
    ctx.backend.setPreCommitHook(undefined);
    ctx.backend.setViewBarrier('v-auth', false);
    expect(op1Res.status).toBe('fulfilled');
    expect(op2Res.status).toBe('rejected');
    if (op2Res.status === 'rejected') {
      assert.ok(isStorageError(op2Res.reason) && op2Res.reason.code === 'denied');
      expect((op2Res.reason as StorageDeniedError).reason).toBeUndefined();
    }
    expect(await g2.readRecord('v-auth', 'k')).toBe('v0');

    let maintCalls = 0;
    const mDir = mkdtempSync(join(tmpdir(), 'cm-sqlite-k5b2-maint-'));
    const mKernel = createSqliteKernel({
      path: join(mDir, 'maint.db'),
      moduleId: 'engram-live',
      durable: { generations: true, fences: true },
      generation: {
        fencing: 'required',
        maintenance: {
          maintenanceFence: () => {
            maintCalls += 1;
            return { fenceId: 'maint-rot', epoch: String(maintCalls) };
          },
        },
      },
    });
    opened.push({ kernel: mKernel, dir: mDir });
    const mBound = (mKernel.bindNew(makeGrant()) as unknown as ScopedRuntime).generationsExact(CLAIM_GEN);
    await expectDeniedNoReason(() => mBound.dispose('v-m'), 'maintenance fence rotated before commit linearization denied');
  });

  it('Finding 3: clears stamp on unstamped replacement and enforces Rule 3.5 for both missing-stamp variants', async () => {
    const desc: GenerationDescriptorConfig = {
      recordRules: [{ prefix: 'ref:', mutability: 'mutable-visibility', observationDomain: 'refs' }],
      privateViewPrefixes: [],
      observationDomains: ['refs'],
      allowMutableProjectionTombstones: false,
    };
    const ctx = createSqliteIndexedFixture({ generation: { descriptor: desc } });
    const g = ctx.bound.generationsExact(CLAIM_GEN);

    const hInit = await g.begin('v-f3-init');
    await g.stage(hInit, { records: { 'ref:a': 'v1' }, observationFrontier: { domains: { refs: '5' } } });
    await g.stage(hInit, { records: { 'ref:a': 'v2' } });
    await expectCode(() => g.sealStep(hInit, 5), 'invalid-command', 'Finding 3 (initial domain): unstamped replacement fails sealStep');

    const seed = await g.begin('v-f3-pub');
    await g.stage(seed, { records: { 'ref:seed': 's' }, observationFrontier: { domains: { refs: '5' } } });
    await sealAllPort(g, seed);
    await g.publish(seed, { metadata: 'G0' });

    const hPub = await g.begin('v-f3-pub');
    await g.stage(hPub, { records: { 'ref:a': 'v1' }, observationFrontier: { domains: { refs: '6' } } });
    await g.stage(hPub, { records: { 'ref:a': 'v2' } });
    try {
      await g.sealStep(hPub, 5);
      assert.fail('Finding 3 (published frontier): expected cas-conflict');
    } catch (err) {
      assert.ok(isStorageError(err) && err.code === 'cas-conflict');
      expect(err.message).toBe('stale observation frontier');
    }
  });

  it('Finding 4: enforces immutable canonical identity on ordinary publish and preserves cross-view logical visibility on rebase', async () => {
    const desc: GenerationDescriptorConfig = {
      recordRules: [
        { prefix: 'commit:', mutability: 'immutable-canonical', dependentProjections: ['p:summary:'] },
        { prefix: 'ref:', mutability: 'mutable-visibility', observationDomain: 'refs' },
      ],
      projectionRules: [{ prefix: 'p:summary:', allowTombstone: false }],
      privateViewPrefixes: [],
      observationDomains: ['refs'],
      allowMutableProjectionTombstones: false,
    };
    const ctx = createSqliteIndexedFixture({ generation: { descriptor: desc } });
    const g = ctx.bound.generationsExact(CLAIM_GEN);

    const gA0 = await g.begin('v-a');
    await g.stage(gA0, { records: { 'commit:c1': 'canonical-v1' } });
    await sealAllPort(g, gA0);
    await g.publish(gA0, { metadata: 'A0' });

    const gA1Bad = await g.begin('v-a');
    await g.stage(gA1Bad, { records: { 'commit:c1': 'tampered-same-view' } });
    await sealAllPort(g, gA1Bad);
    await expectCode(() => g.publish(gA1Bad, { metadata: 'A1-bad' }), 'idempotency-conflict', 'same-view immutable overwrite refused on publish');
    expect(await g.readRecord('v-a', 'commit:c1')).toBe('canonical-v1');
    expect(ctx.backend.hasCanonicalRecord('commit:c1')).toBe('canonical-v1');

    const gB0Bad = await g.begin('v-b');
    await g.stage(gB0Bad, { records: { 'commit:c1': 'tampered-cross-view' } });
    await sealAllPort(g, gB0Bad);
    await expectCode(() => g.publish(gB0Bad, { metadata: 'B0-bad' }), 'idempotency-conflict', 'cross-view immutable overwrite refused on publish');
    expect(await g.readRecord('v-b', 'commit:c1')).toBeNull();
    expect(ctx.backend.hasCanonicalRecord('commit:c1')).toBe('canonical-v1');

    const gMain0 = await g.begin('v-main');
    await g.stage(gMain0, { records: { 'ref:main': 'r0' }, observationFrontier: { domains: { refs: '1' } } });
    await sealAllPort(g, gMain0);
    await g.publish(gMain0, { metadata: 'M0' });

    const hist = await g.begin('v-main');
    await g.stage(hist, {
      records: { 'commit:c1': 'canonical-v1' },
      projections: { 'p:summary:c1': 'sum-c1' },
    });

    const hot = await g.begin('v-main');
    await g.stage(hot, { records: { 'ref:main': 'r1' }, observationFrontier: { domains: { refs: '2' } } });
    await sealAllPort(g, hot);
    await g.publish(hot, { metadata: 'M1' });

    const reb = await g.rebase(hist);
    assert.equal(reb.outcome, 'rebased');
    expect(reb.droppedRecords).toEqual([]);
    expect(reb.droppedProjections).toEqual([]);
    expect(ctx.backend.stagedRecordKeys(reb.generation)).not.toContain('commit:c1');
    await sealAllPort(g, reb);
    await g.publish(reb, { metadata: 'M2' });
    expect(await g.readRecord('v-main', 'commit:c1')).toBe('canonical-v1');
    expect(await g.readProjection('v-main', 'p:summary:c1')).toBe('sum-c1');
  });

  it('Finding 5: links relationship membership endpoints in Rule 4.1 closure graph so genuine membership intersection evicts entire closure', async () => {
    const desc: GenerationDescriptorConfig = {
      recordRules: [{ prefix: 'commit:', mutability: 'immutable-canonical', dependentProjections: ['p:summary:'] }],
      membershipRules: [{ prefix: 'commit:', allowRemoval: true, observationDomain: 'refs' }],
      projectionRules: [{ prefix: 'p:summary:', allowTombstone: false }],
      relationshipRules: [{ relationshipType: 'parent', mutability: 'mutable-visibility', observationDomain: 'refs' }],
      privateViewPrefixes: [],
      observationDomains: ['refs'],
      allowMutableProjectionTombstones: false,
    };
    const ctx = createSqliteIndexedFixture({ generation: { descriptor: desc } });
    const g = ctx.bound.generationsExact(CLAIM_GEN);

    const g0 = await g.begin('v-rel-mem');
    await g.stage(g0, {
      records: { 'commit:B': 'body-B' },
      memberships: { 'commit:B': true },
      observationFrontier: { domains: { refs: '1' } },
    });
    await sealAllPort(g, g0);
    await g.publish(g0, { metadata: 'G0' });

    const hist = await g.begin('v-rel-mem');
    await g.stage(hist, {
      records: { 'commit:A': 'body-A' },
      memberships: { 'commit:A': true, 'commit:B': true },
      projections: { 'p:summary:A': 'sum-A' },
      relationships: [{ kind: 'add', relation: 'parent', from: 'commit:A', to: 'commit:B' }],
      observationFrontier: { domains: { refs: '2' } },
    });

    const hot = await g.begin('v-rel-mem');
    await g.stage(hot, { memberships: { 'commit:B': false }, observationFrontier: { domains: { refs: '2' } } });
    await sealAllPort(g, hot);
    await g.publish(hot, { metadata: 'G1' });

    const reb = await g.rebase(hist);
    assert.equal(reb.outcome, 'rebased');
    expect(reb.droppedRecords).toEqual(['commit:A']);
    expect(reb.droppedMemberships).toEqual(['commit:A', 'commit:B']);
    expect(reb.droppedProjections).toEqual(['p:summary:A']);
    expect(await g.sealStep(reb, 10)).toEqual({ state: 'sealed', remaining: 0 });
  });

  it('Finding 6: applies descriptor privacy on pin-first registration and scrubs private view names & canonical payloads on private purge with live leases', async () => {
    const desc: GenerationDescriptorConfig = {
      recordRules: [
        { prefix: 'commit:', mutability: 'immutable-canonical' },
        { prefix: 'k:', mutability: 'mutable-visibility' },
      ],
      privateViewPrefixes: ['priv:'],
      observationDomains: [],
      allowMutableProjectionTombstones: false,
    };
    const ctx = createSqliteIndexedFixture({ generation: { descriptor: desc } });
    const g = ctx.bound.generationsExact(CLAIM_GEN);
    const v1 = ctx.bound.leasedSnapshotsV1();
    const v2 = ctx.bound.leasedSnapshotsV2(CLAIM_V2);

    const cPub = await g.begin('repo:committed');
    await g.stage(cPub, { records: { 'commit:committed-1': 'COMMITTED-BODY-SAFE' } });
    await sealAllPort(g, cPub);
    await g.publish(cPub, { metadata: 'C0' });

    const privView = 'priv:pin-first-secret-99';
    const pinFirstV2 = await v2.pin([privView], 60_000);
    const pinFirstV1 = await v1.pin([privView], 60_000);
    expect(pinFirstV2.generations[privView]).toBeNull();
    expect(pinFirstV1.generations[privView]).toBeNull();

    const g0 = await g.begin(privView);
    await g.stage(g0, { records: { 'commit:priv-only-99': 'SECRET-CANONICAL-BLOB-99', 'k:1': 'secret-val-99' } });
    await sealAllPort(g, g0);
    await g.publish(g0, { metadata: 'priv-meta-99' });

    const pinLiveV2 = await v2.pin([privView], 60_000);
    const pinLiveV1 = await v1.pin([privView], 60_000);

    const pred = await g.begin(privView, { producerGenerationId: 'priv-prod-99' });
    const g1 = await g.begin(privView);
    await g.stage(g1, { records: { 'k:1': 'secret-val-100' } });
    await sealAllPort(g, g1);
    await g.publish(g1, { metadata: 'priv-meta-100' });
    await g.rebase(pred);

    await ctx.backend.purgeViewGenerations(ctx.commitCtx('maintain'), privView, 'private');

    expect(ctx.backend.serializedStateContains('pin-first-secret-99')).toBe(false);
    expect(ctx.backend.serializedStateContains('SECRET-CANONICAL-BLOB-99')).toBe(false);
    expect(ctx.backend.serializedStateContains('priv-only-99')).toBe(false);
    expect(ctx.backend.serializedStateContains('priv-prod-99')).toBe(false);

    expect(await g.readRecord('repo:committed', 'commit:committed-1')).toBe('COMMITTED-BODY-SAFE');
    await expectReason(() => v2.readPinned(pinLiveV2, privView, 'k:1'), 'not-retained', 'live v2 pin reads not-retained after private purge');
    await expectReason(() => v1.readPinned(pinLiveV1, privView, 'k:1'), 'not-retained', 'live v1 pin reads not-retained after private purge');
    await expectDeniedNoReason(() => v2.pin([privView], 60_000, { reopenBoundary: pinLiveV2.boundaryToken }), 'reopening privately purged boundary token denied with undefined reason');

    const ev = await ctx.backend.lifecycleEvidence(ctx.commitCtx('maintain'), g0.generation);
    assert.ok(ev !== null);
    expect(ev.e1.retention).toBe('disposed');
    expect(ev.lineage.purged).toBe('private');
    const privRec = await g.rebase(pred, { guardedRecords: ['k:totally-different'] });
    assert.equal(privRec.outcome, 'retired-unavailable');
    expect(privRec.retiredReason).toBe('private-disposed');
  });

  it('Finding 7: binds each simultaneous v2 acquisition to a unique token and independent lifetime/horizon', async () => {
    const ctx = createSqliteIndexedFixture({
      backendOptions: { leasePolicyV2: { maxPinTtlMs: 60_000, pinMetadataRetentionMs: 60_000 } },
    });
    const g = ctx.bound.generationsExact(CLAIM_GEN);
    const v2 = ctx.bound.leasedSnapshotsV2(CLAIM_V2);

    const g0 = await g.begin('v-ttl');
    await g.stage(g0, { records: { k: 'v0' } });
    await sealAllPort(g, g0);
    await g.publish(g0, { metadata: 'G0' });

    const [longPin, shortPin] = await Promise.all([v2.pin(['v-ttl'], 60_000), v2.pin(['v-ttl'], 1_000)]);
    expect(longPin.boundaryToken.token).not.toBe(shortPin.boundaryToken.token);

    const [shortPin2, longPin2] = await Promise.all([v2.pin(['v-ttl'], 1_000), v2.pin(['v-ttl'], 60_000)]);
    expect(shortPin2.boundaryToken.token).not.toBe(longPin2.boundaryToken.token);

    ctx.advanceBoth(61_000);
    await expectDeniedNoReason(() => v2.pin(['v-ttl'], 10_000, { reopenBoundary: shortPin.boundaryToken }), 'short-TTL token expired at its own horizon');
    await expectDeniedNoReason(() => v2.pin(['v-ttl'], 10_000, { reopenBoundary: shortPin2.boundaryToken }), 'short-TTL token not extended by simultaneous long-TTL token');
    const reopenedLong = await v2.pin(['v-ttl'], 10_000, { reopenBoundary: longPin.boundaryToken });
    expect(await v2.readPinned(reopenedLong, 'v-ttl', 'k')).toBe('v0');
    const reopenedLong2 = await v2.pin(['v-ttl'], 10_000, { reopenBoundary: longPin2.boundaryToken });
    expect(await v2.readPinned(reopenedLong2, 'v-ttl', 'k')).toBe('v0');
  });

  it('Finding 8: sorts dropped keys in canonical UTF-8 byte order (supplementary-plane discriminator) and counts carried stamps in maxOutputBytes', async () => {
    const desc: GenerationDescriptorConfig = {
      recordRules: [{ prefix: 'ref:', mutability: 'mutable-visibility', observationDomain: 'refs' }],
      membershipRules: [{ prefix: 'm:', allowRemoval: true, observationDomain: 'refs' }],
      projectionRules: [{ prefix: 'p:', allowTombstone: false, observationDomain: 'refs' }],
      privateViewPrefixes: [],
      observationDomains: ['refs'],
      allowMutableProjectionTombstones: false,
    };
    const ctx = createSqliteIndexedFixture({ generation: { descriptor: desc } });
    const g = ctx.bound.generationsExact(CLAIM_GEN);

    const bmpHigh = '\uE000';
    const supp = '\u{1F600}';
    const histUtf8 = await g.begin('v-utf8');
    await g.stage(histUtf8, {
      records: { [`ref:${supp}`]: 'a', [`ref:${bmpHigh}`]: 'b' },
      memberships: { [`m:${supp}`]: true, [`m:${bmpHigh}`]: true },
      projections: { [`p:${supp}`]: 'a', [`p:${bmpHigh}`]: 'b' },
      observationFrontier: { domains: { refs: '1' } },
    });
    const hotUtf8 = await g.begin('v-utf8');
    await g.stage(hotUtf8, {
      records: { [`ref:${supp}`]: 'x', [`ref:${bmpHigh}`]: 'y' },
      memberships: { [`m:${supp}`]: false, [`m:${bmpHigh}`]: false },
      projections: { [`p:${supp}`]: 'x', [`p:${bmpHigh}`]: 'y' },
      observationFrontier: { domains: { refs: '2' } },
    });
    await sealAllPort(g, hotUtf8);
    await g.publish(hotUtf8, { metadata: 'G1' });

    const rebUtf8 = await g.rebase(histUtf8);
    assert.equal(rebUtf8.outcome, 'rebased');
    expect(rebUtf8.droppedRecords).toEqual([`ref:${bmpHigh}`, `ref:${supp}`]);
    expect(rebUtf8.droppedMemberships).toEqual([`m:${bmpHigh}`, `m:${supp}`]);
    expect(rebUtf8.droppedProjections).toEqual([`p:${bmpHigh}`, `p:${supp}`]);

    const histStamp = await g.begin('v-stamp-budget');
    const hugeStamp = '9'.repeat(300);
    await g.stage(histStamp, { records: { 'ref:a': '1' }, observationFrontier: { domains: { refs: hugeStamp } } });
    const hotStamp = await g.begin('v-stamp-budget');
    await g.stage(hotStamp, { records: { 'ref:other': '2' }, observationFrontier: { domains: { refs: '1' } } });
    await sealAllPort(g, hotStamp);
    await g.publish(hotStamp, { metadata: 'G1' });

    try {
      await g.rebase(histStamp, {}, { workBudget: { maxOutputBytes: 250 } });
      assert.fail('Finding 8: expected maxOutputBytes capacity-exceeded due to carried stamps');
    } catch (err) {
      assert.ok(isStorageError(err) && err.code === 'capacity-exceeded');
      expect(err.message).toMatch(/maxOutputBytes/);
    }
    expect(await g.state('v-stamp-budget', histStamp.generation)).toBe('staging');
    expect((await g.rebase(histStamp, {}, { workBudget: { maxOutputBytes: 1024 } })).outcome).toBe('rebased');
  });
});
