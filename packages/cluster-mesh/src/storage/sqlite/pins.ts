// Row 16 (S2g) — Durable SQLite leased pins (v1 & v2) and authenticated
// boundary tokens (SPEC_L3A v4.2 §§8.3, 15, 16.1).

import { createHmac, randomBytes } from 'node:crypto';
import type {
  LeasedSnapshotBackendPort,
  LeasedSnapshotsV2Policy,
} from '../backend.js';
import type {
  GenerationPinV2,
  PinAcquisitionOptionsV2,
  QualifiedAuthorityReadContext,
  StorageScope,
} from '../contracts.js';
import type { GenerationDescriptorConfig } from '../descriptor.js';
import {
  StorageDeniedError,
  StorageInvalidCommandError,
  StorageNotFoundError,
} from '../errors.js';
import type { GenerationPin } from '../generations.js';
import type { SqliteEngine } from './engine.js';

export const DEFAULT_SQLITE_LEASE_POLICY_V2: Readonly<LeasedSnapshotsV2Policy> = Object.freeze({
  maxPinTtlMs: 3_600_000,
  pinMetadataRetentionMs: 86_400_000,
});

export interface SqlitePinHost {
  readonly engine: SqliteEngine;
  readonly leasePolicyV2?: Readonly<LeasedSnapshotsV2Policy>;
  readonly backendClock?: () => string;
  readonly tokenSecretOverride?: string;
  scopeKey(moduleId: string, incarnation: string, scope: StorageScope): string;
  runRead<T>(
    ctx: QualifiedAuthorityReadContext,
    requiredViews: readonly string[],
    body: () => T,
  ): Promise<T>;
  runReadWrite<T>(
    ctx: QualifiedAuthorityReadContext,
    requiredViews: readonly string[],
    body: () => Promise<T> | T,
  ): Promise<T>;
  checkBarriers(scope: StorageScope, views: readonly string[]): void;
  ensureViewRegistry(
    scopeKey: string,
    view: string,
    descriptor: GenerationDescriptorConfig | null,
  ): { readonly viewRef: string; readonly view: string; readonly privacy: 'committed' | 'private' };
  lookupViewRegistry(
    scopeKey: string,
    view: string,
  ): { readonly viewRef: string; readonly view: string; readonly privacy: 'committed' | 'private' } | undefined;
  viewNameForRef(scopeKey: string, viewRef: string): string | undefined;
  readViewRow(scopeKey: string, view: string): { generation: string | null; version: number };
  ensureIncarnationTokenSecret(moduleId: string, storeIncarnation: string): string;
  resolveDescriptor(moduleId: string, storeIncarnation: string, explicit?: GenerationDescriptorConfig | null): GenerationDescriptorConfig | null;
  readPublishedRecord(scopeKey: string, viewRef: string, pointerVersion: number, key: string): string | null;
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const canonicalJcs = (value: unknown): string => {
  if (value === null || typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJcs(v)).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort(cmp);
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJcs(obj[k])}`).join(',')}}`;
};

const issue = (prefix: string): string => `${prefix}-${randomBytes(12).toString('hex')}`;

const checkName = (value: unknown, what: string): string => {
  if (typeof value !== 'string' || value.length === 0 || value === '__proto__') {
    throw new StorageInvalidCommandError(`invalid ${what}`);
  }
  return value;
};

interface PinDbRow {
  pin: string;
  profile: string | null;
  module_id: string;
  tenant_id: string;
  workspace_id: string;
  store_incarnation: string;
  authority_binding_json: string | null;
  generations_json: string | null;
  generations_by_ref_json: string | null;
  token: string | null;
  issued_at: string | null;
  expires_at: string;
  expires_at_ms: number | null;
  released: number;
  released_at: string | null;
}

interface TokenDbRow {
  token: string;
  token_id: string;
  module_id: string;
  tenant_id: string;
  workspace_id: string;
  store_incarnation: string;
  view_refs_json: string;
  authority_binding_json: string | null;
  generations_by_ref_json: string;
  null_at_zero_by_ref_json: string;
  issued_at: string;
  expires_at_ms: number;
  horizon_ms: number;
}

export class SqlitePinStore implements LeasedSnapshotBackendPort {
  constructor(private readonly host: SqlitePinHost) {}

  #backendNowMs(ctx: { readonly kernelClock: () => string }): number {
    return Date.parse(this.host.backendClock ? this.host.backendClock() : ctx.kernelClock());
  }

  #kernelNowMs(ctx: { readonly kernelClock: () => string }): number {
    return Date.parse(ctx.kernelClock());
  }

  #signToken(moduleId: string, storeIncarnation: string, payload: string): string {
    const secret = this.host.tokenSecretOverride ?? this.host.ensureIncarnationTokenSecret(moduleId, storeIncarnation);
    return `bdt-${createHmac('sha256', secret).update(payload, 'utf8').digest('hex')}`;
  }

  #parseMap(json: string | null): Record<string, string | null> | null {
    if (json === null) return null;
    return JSON.parse(json) as Record<string, string | null>;
  }

  #pinnedViewsForRow(scopeKey: string, row: PinDbRow): string[] {
    const byRef = this.#parseMap(row.generations_by_ref_json);
    if (byRef) {
      const views: string[] = [];
      for (const vRef of Object.keys(byRef)) {
        const name = this.host.viewNameForRef(scopeKey, vRef);
        if (name !== undefined) views.push(name);
      }
      return views;
    }
    const legacy = this.#parseMap(row.generations_json);
    return Object.keys(legacy ?? {});
  }

  #resolvePinnedGeneration(
    scopeKey: string,
    row: PinDbRow,
    pin: { readonly generations?: Readonly<Record<string, string | null>> },
    view: string,
  ): string | null {
    const byRef = this.#parseMap(row.generations_by_ref_json);
    if (byRef) {
      const reg = this.host.lookupViewRegistry(scopeKey, view);
      if (reg) {
        if (!Object.hasOwn(byRef, reg.viewRef)) {
          throw new StorageInvalidCommandError('view is not pinned');
        }
        return byRef[reg.viewRef] ?? null;
      }
      // View registry row purged -> resolve via opaque viewRef + E1 without retained view names
      if (pin.generations && Object.hasOwn(pin.generations, view)) {
        const callerGen = pin.generations[view];
        if (typeof callerGen === 'string') {
          const e1 = this.host.engine.db
            .prepare('SELECT view_ref AS viewRef FROM cm_gen_e1 WHERE scope_key = ? AND generation = ?')
            .get(scopeKey, callerGen) as { viewRef: string } | undefined;
          for (const [vRef, gId] of Object.entries(byRef)) {
            if (gId === callerGen && this.host.viewNameForRef(scopeKey, vRef) === undefined && e1?.viewRef === vRef) {
              return callerGen;
            }
          }
        } else if (callerGen === null) {
          for (const [vRef, gId] of Object.entries(byRef)) {
            if (gId === null && this.host.viewNameForRef(scopeKey, vRef) === undefined) {
              return null;
            }
          }
        }
      }
      throw new StorageInvalidCommandError('view is not pinned');
    }
    const legacy = this.#parseMap(row.generations_json);
    if (!legacy || !Object.hasOwn(legacy, view)) {
      throw new StorageInvalidCommandError('view is not pinned');
    }
    return legacy[view] ?? null;
  }

  #readGenMeta(
    scopeKey: string,
    genId: string,
  ): {
    viewRef: string;
    pointerVersion: number | null;
    corrupted: boolean;
    legacyContentJson: string | null;
  } | null {
    const row = this.host.engine.db
      .prepare(
        `SELECT view_ref AS viewRef, pointer_version AS pointerVersion, content_json AS contentJson, corrupted
         FROM cm_gen_generations WHERE scope_key = ? AND generation = ?`,
      )
      .get(scopeKey, genId) as
      | { viewRef: string; pointerVersion: number | null; contentJson: string | null; corrupted: number }
      | undefined;
    if (!row) return null;
    return {
      viewRef: row.viewRef,
      pointerVersion: row.pointerVersion !== null ? Number(row.pointerVersion) : null,
      corrupted: Number(row.corrupted) === 1,
      legacyContentJson: row.contentJson,
    };
  }

  #readGenValue(
    scopeKey: string,
    meta: { viewRef: string; pointerVersion: number | null; corrupted: boolean; legacyContentJson: string | null },
    key: string,
  ): string | null {
    if (meta.legacyContentJson !== null) {
      const content = JSON.parse(meta.legacyContentJson) as Record<string, string>;
      return Object.hasOwn(content, key) ? content[key]! : null;
    }
    return this.host.readPublishedRecord(scopeKey, meta.viewRef, meta.pointerVersion!, key);
  }

  #readE1(scopeKey: string, genId: string): { viewRef: string; state: string; retention: string } | undefined {
    return this.host.engine.db
      .prepare('SELECT view_ref AS viewRef, state, retention FROM cm_gen_e1 WHERE scope_key = ? AND generation = ?')
      .get(scopeKey, genId) as { viewRef: string; state: string; retention: string } | undefined;
  }

  /** Computes the set of generations retained by any currently live v1 or v2 pin in scope. */
  livePinnedGenerations(scopeKey: string, kernelNowMs: number, backendNowMs: number): Set<string> {
    const rows = this.host.engine.db
      .prepare(
        `SELECT profile, generations_json, generations_by_ref_json, expires_at, expires_at_ms, released, released_at
         FROM cm_gen_pins
         WHERE scope_key = ?`,
      )
      .all(scopeKey) as unknown as readonly Pick<
      PinDbRow,
      'profile' | 'generations_json' | 'generations_by_ref_json' | 'expires_at' | 'expires_at_ms' | 'released' | 'released_at'
    >[];
    const retained = new Set<string>();
    for (const row of rows) {
      const profile = row.profile ?? 'leased-snapshots-v1';
      const map = this.#parseMap(row.generations_by_ref_json) ?? this.#parseMap(row.generations_json) ?? {};
      const live =
        profile === 'leased-snapshots-v1'
          ? Number(row.released) === 0 && kernelNowMs < Date.parse(row.expires_at)
          : row.released_at === null && backendNowMs < (row.expires_at_ms !== null ? Number(row.expires_at_ms) : Date.parse(row.expires_at));
      if (live) {
        for (const genId of Object.values(map)) {
          if (typeof genId === 'string') retained.add(genId);
        }
      }
    }
    return retained;
  }

  /** Reclaims v2 pin and token metadata whose metadata horizon has elapsed (R6-N11). */
  reclaimExpiredV2Metadata(nowMs: number): number {
    const retentionMs = this.host.leasePolicyV2?.pinMetadataRetentionMs ?? 0;
    const removedPins = this.host.engine.db
      .prepare(
        `DELETE FROM cm_gen_pins
         WHERE profile = 'leased-snapshots-v2'
           AND expires_at_ms IS NOT NULL
           AND (expires_at_ms + ?) <= ?`,
      )
      .run(retentionMs, nowMs) as { changes?: number };
    this.host.engine.db.prepare('DELETE FROM cm_gen_boundary_tokens WHERE horizon_ms <= ?').run(nowMs);
    return Number(removedPins.changes ?? 0);
  }

  /** Deletes private boundary tokens referencing a purged private viewRef. */
  purgePrivateTokensForViewRef(scopeKey: string, viewRef: string): void {
    const tokens = this.host.engine.db
      .prepare('SELECT token, view_refs_json AS viewRefsJson FROM cm_gen_boundary_tokens WHERE scope_key = ?')
      .all(scopeKey) as unknown as readonly { token: string; viewRefsJson: string }[];
    const del = this.host.engine.db.prepare('DELETE FROM cm_gen_boundary_tokens WHERE scope_key = ? AND token = ?');
    for (const row of tokens) {
      const refs = JSON.parse(row.viewRefsJson) as string[];
      if (refs.includes(viewRef)) {
        del.run(scopeKey, row.token);
      }
    }
  }

  // ---- v1 ----

  acquirePinV1(ctx: QualifiedAuthorityReadContext, views: readonly string[], ttlMs: number): Promise<GenerationPin> {
    const validViews = views.map((v) => checkName(v, 'view'));
    const scopeKey = this.host.scopeKey(ctx.moduleId, ctx.storeIncarnation, ctx.scope);
    return this.host.runReadWrite(ctx, validViews, () => {
      const descriptor = this.host.resolveDescriptor(ctx.moduleId, ctx.storeIncarnation, ctx.descriptor);
      const generations: Record<string, string | null> = {};
      const generationsByRef: Record<string, string | null> = {};
      for (const valid of validViews) {
        const reg = this.host.ensureViewRegistry(scopeKey, valid, descriptor);
        const viewRow = this.host.readViewRow(scopeKey, valid);
        generations[valid] = viewRow.generation;
        generationsByRef[reg.viewRef] = viewRow.generation;
      }
      const id = issue('pin');
      const issuedAt = ctx.kernelClock();
      const expiresAt = new Date(this.#kernelNowMs(ctx) + ttlMs).toISOString();
      this.host.engine.db
        .prepare(
          `INSERT INTO cm_gen_pins(
             scope_key, pin, profile, module_id, tenant_id, workspace_id, store_incarnation,
             generations_by_ref_json, issued_at, expires_at, released
           ) VALUES(?, ?, 'leased-snapshots-v1', ?, ?, ?, ?, ?, ?, ?, 0)`,
        )
        .run(
          scopeKey,
          id,
          ctx.moduleId,
          ctx.scope.tenantId,
          ctx.scope.workspaceId,
          ctx.storeIncarnation,
          JSON.stringify(generationsByRef),
          issuedAt,
          expiresAt,
        );
      return Object.freeze({ pin: id, generations: Object.freeze({ ...generations }), expiresAt });
    });
  }

  readPinnedV1(ctx: QualifiedAuthorityReadContext, pin: GenerationPin, view: string, key: string): Promise<string | null> {
    const scopeKey = this.host.scopeKey(ctx.moduleId, ctx.storeIncarnation, ctx.scope);
    return this.host.runRead(ctx, [view], () => {
      const pinId = checkName(pin?.pin, 'pin');
      const row = this.host.engine.db
        .prepare('SELECT * FROM cm_gen_pins WHERE scope_key = ? AND pin = ?')
        .get(scopeKey, pinId) as PinDbRow | undefined;
      if (!row || (row.profile !== null && row.profile !== 'leased-snapshots-v1')) {
        throw new StorageNotFoundError('unknown pin');
      }
      const released = Number(row.released) === 1;
      const expired = this.#kernelNowMs(ctx) >= Date.parse(row.expires_at);
      if (released || expired) {
        throw new StorageDeniedError(released ? 'pin released' : 'pin expired', released ? 'released' : 'expired');
      }
      const genId = this.#resolvePinnedGeneration(scopeKey, row, pin, view);
      if (genId === null) return null;
      const meta = this.#readGenMeta(scopeKey, genId);
      if (!meta || meta.corrupted || meta.pointerVersion === null) {
        throw new StorageDeniedError('pinned generation is not retained', 'not-retained');
      }
      return this.#readGenValue(scopeKey, meta, key);
    });
  }

  releasePinV1(ctx: QualifiedAuthorityReadContext, pin: GenerationPin): Promise<void> {
    const scopeKey = this.host.scopeKey(ctx.moduleId, ctx.storeIncarnation, ctx.scope);
    return this.host.runReadWrite(ctx, [], () => {
      const pinId = checkName(pin?.pin, 'pin');
      const row = this.host.engine.db
        .prepare('SELECT profile FROM cm_gen_pins WHERE scope_key = ? AND pin = ?')
        .get(scopeKey, pinId) as { profile: string | null } | undefined;
      if (!row || (row.profile !== null && row.profile !== 'leased-snapshots-v1')) {
        throw new StorageNotFoundError('unknown pin');
      }
      this.host.engine.db
        .prepare('UPDATE cm_gen_pins SET released = 1 WHERE scope_key = ? AND pin = ?')
        .run(scopeKey, pinId);
    });
  }

  // ---- v2 ----

  #authenticV2Pin(scopeKey: string, ctx: QualifiedAuthorityReadContext, pin: GenerationPinV2): PinDbRow | null {
    if (!pin || typeof pin !== 'object' || pin.profile !== 'leased-snapshots-v2') return null;
    if (typeof pin.pin !== 'string' || pin.pin.length === 0 || pin.pin === '__proto__') return null;
    if (pin.storeIncarnation !== ctx.storeIncarnation) return null;
    const row = this.host.engine.db
      .prepare('SELECT * FROM cm_gen_pins WHERE scope_key = ? AND pin = ?')
      .get(scopeKey, pin.pin) as PinDbRow | undefined;
    if (!row || row.profile !== 'leased-snapshots-v2') return null;
    if (
      row.module_id !== ctx.moduleId ||
      row.store_incarnation !== ctx.storeIncarnation ||
      row.tenant_id !== ctx.scope.tenantId ||
      row.workspace_id !== ctx.scope.workspaceId
    ) {
      return null;
    }
    const policy = this.host.leasePolicyV2;
    if (!policy || row.expires_at_ms === null) return null;
    const nowMs = this.#backendNowMs(ctx);
    if (nowMs >= Number(row.expires_at_ms) + policy.pinMetadataRetentionMs) return null;
    return row;
  }

  acquirePinV2(
    ctx: QualifiedAuthorityReadContext,
    views: readonly string[],
    ttlMs: number,
    options: PinAcquisitionOptionsV2,
  ): Promise<GenerationPinV2> {
    const normalizedViews = [...new Set(views.map((v) => checkName(v, 'view')))].sort(cmp);
    const scopeKey = this.host.scopeKey(ctx.moduleId, ctx.storeIncarnation, ctx.scope);
    return this.host.runReadWrite(ctx, normalizedViews, async () => {
      const policy = this.host.leasePolicyV2!;
      const descriptor = this.host.resolveDescriptor(ctx.moduleId, ctx.storeIncarnation, ctx.descriptor);
      const nowMs = this.#backendNowMs(ctx);
      const nowIso = new Date(nowMs).toISOString();

      let generations: Record<string, string | null>;
      let generationsByRef: Record<string, string | null>;
      let nullAtZero: Record<string, boolean>;
      let nullAtZeroByRef: Record<string, boolean>;
      let viewRefs: string[];
      let authorityBinding: unknown = undefined;

      if (options.reopenBoundary !== undefined) {
        const tokStr = options.reopenBoundary?.token;
        if (typeof tokStr !== 'string' || tokStr.length === 0) throw new StorageDeniedError('Denied');
        const rec = this.host.engine.db
          .prepare('SELECT * FROM cm_gen_boundary_tokens WHERE scope_key = ? AND token = ?')
          .get(scopeKey, tokStr) as TokenDbRow | undefined;
        if (!rec) throw new StorageDeniedError('Denied');
        if (
          rec.module_id !== ctx.moduleId ||
          rec.store_incarnation !== ctx.storeIncarnation ||
          rec.tenant_id !== ctx.scope.tenantId ||
          rec.workspace_id !== ctx.scope.workspaceId
        ) {
          throw new StorageDeniedError('Denied');
        }
        if (nowMs >= Number(rec.horizon_ms)) throw new StorageDeniedError('Denied');
        const recViewRefs = JSON.parse(rec.view_refs_json) as string[];
        if (recViewRefs.length !== normalizedViews.length) throw new StorageDeniedError('Denied');

        const recGenByRef = JSON.parse(rec.generations_by_ref_json) as Record<string, string | null>;
        const recNullAtZeroByRef = JSON.parse(rec.null_at_zero_by_ref_json) as Record<string, boolean>;
        const recAuthorityBinding = rec.authority_binding_json !== null ? (JSON.parse(rec.authority_binding_json) as unknown) : undefined;

        const reconstructedGenerations: Record<string, string | null> = {};
        const reconstructedNullAtZero: Record<string, boolean> = {};
        for (let i = 0; i < normalizedViews.length; i++) {
          const v = normalizedViews[i]!;
          const vRef = recViewRefs[i]!;
          const reg = this.host.lookupViewRegistry(scopeKey, v);
          if (reg && reg.viewRef !== vRef) throw new StorageDeniedError('Denied');
          reconstructedGenerations[v] = recGenByRef[vRef] ?? null;
          reconstructedNullAtZero[v] = recNullAtZeroByRef[vRef] === true;
        }

        const expectedSig = this.#signToken(
          rec.module_id,
          rec.store_incarnation,
          canonicalJcs({
            authorityBinding: recAuthorityBinding,
            expiresAtMs: Number(rec.expires_at_ms),
            generations: reconstructedGenerations,
            horizonMs: Number(rec.horizon_ms),
            issuedAt: rec.issued_at,
            moduleId: rec.module_id,
            nullAtZero: reconstructedNullAtZero,
            scope: { tenantId: rec.tenant_id, workspaceId: rec.workspace_id },
            storeIncarnation: rec.store_incarnation,
            tokenId: rec.token_id,
            views: normalizedViews,
          }),
        );
        if (expectedSig !== rec.token) throw new StorageDeniedError('Denied');
        await ctx.assertReadAuthority(normalizedViews, recAuthorityBinding);
        this.host.checkBarriers(ctx.scope, normalizedViews);

        for (let i = 0; i < normalizedViews.length; i++) {
          const v = normalizedViews[i]!;
          const vRef = recViewRefs[i]!;
          const genId = reconstructedGenerations[v];
          if (genId === null) {
            if (!reconstructedNullAtZero[v]) throw new StorageDeniedError('Denied');
          } else if (typeof genId === 'string') {
            const e1 = this.#readE1(scopeKey, genId);
            if (!e1 || (e1.state !== 'published' && e1.state !== 'superseded') || e1.viewRef !== vRef) {
              throw new StorageDeniedError('Denied');
            }
          } else {
            throw new StorageDeniedError('Denied');
          }
        }

        for (const v of normalizedViews) {
          const genId = reconstructedGenerations[v];
          if (genId === null || genId === undefined) continue;
          const e1 = this.#readE1(scopeKey, genId);
          if (e1?.retention === 'reclaimed' || e1?.retention === 'disposed') {
            throw new StorageDeniedError('pinned generation is not retained', 'not-retained');
          }
          const meta = this.#readGenMeta(scopeKey, genId);
          if (!meta || meta.corrupted || meta.pointerVersion === null) {
            throw new Error(`storage integrity error: retained generation ${genId} payload missing`);
          }
        }

        generations = reconstructedGenerations;
        generationsByRef = { ...recGenByRef };
        nullAtZero = reconstructedNullAtZero;
        nullAtZeroByRef = { ...recNullAtZeroByRef };
        viewRefs = [...recViewRefs];
        authorityBinding = recAuthorityBinding !== undefined ? structuredClone(recAuthorityBinding) : undefined;
      } else {
        generations = {};
        generationsByRef = {};
        nullAtZero = {};
        nullAtZeroByRef = {};
        viewRefs = [];
        authorityBinding = ctx.authorityBinding !== undefined ? structuredClone(ctx.authorityBinding) : undefined;
        for (const v of normalizedViews) {
          const viewRow = this.host.readViewRow(scopeKey, v);
          const reg = this.host.ensureViewRegistry(scopeKey, v, descriptor);
          viewRefs.push(reg.viewRef);
          generations[v] = viewRow.generation;
          generationsByRef[reg.viewRef] = viewRow.generation;
          if (viewRow.generation === null) {
            const atZero = viewRow.version === 0;
            nullAtZero[v] = atZero;
            nullAtZeroByRef[reg.viewRef] = atZero;
          } else {
            nullAtZero[v] = false;
            nullAtZeroByRef[reg.viewRef] = false;
            const e1 = this.#readE1(scopeKey, viewRow.generation);
            if (e1?.retention === 'reclaimed' || e1?.retention === 'disposed') {
              throw new StorageDeniedError('pinned generation is not retained', 'not-retained');
            }
            const meta = this.#readGenMeta(scopeKey, viewRow.generation);
            if (!meta || meta.corrupted || meta.pointerVersion === null) {
              throw new Error(`storage integrity error: retained generation ${viewRow.generation} payload missing`);
            }
          }
        }
      }

      const expiresAtMs = nowMs + ttlMs;
      const expiresAt = new Date(expiresAtMs).toISOString();
      const horizonMs = expiresAtMs + policy.pinMetadataRetentionMs;
      const tokenId = issue('tok');
      const tokenValue = this.#signToken(
        ctx.moduleId,
        ctx.storeIncarnation,
        canonicalJcs({
          authorityBinding,
          expiresAtMs,
          generations,
          horizonMs,
          issuedAt: nowIso,
          moduleId: ctx.moduleId,
          nullAtZero,
          scope: ctx.scope,
          storeIncarnation: ctx.storeIncarnation,
          tokenId,
          views: normalizedViews,
        }),
      );
      const pinId = issue('pin');

      this.host.engine.db
        .prepare(
          `INSERT INTO cm_gen_boundary_tokens(
             scope_key, token, token_id, module_id, tenant_id, workspace_id, store_incarnation,
             view_refs_json, authority_binding_json, generations_by_ref_json, null_at_zero_by_ref_json,
             issued_at, expires_at_ms, horizon_ms
           ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          scopeKey,
          tokenValue,
          tokenId,
          ctx.moduleId,
          ctx.scope.tenantId,
          ctx.scope.workspaceId,
          ctx.storeIncarnation,
          JSON.stringify(viewRefs),
          authorityBinding !== undefined ? JSON.stringify(authorityBinding) : null,
          JSON.stringify(generationsByRef),
          JSON.stringify(nullAtZeroByRef),
          nowIso,
          expiresAtMs,
          horizonMs,
        );

      this.host.engine.db
        .prepare(
          `INSERT INTO cm_gen_pins(
             scope_key, pin, profile, module_id, tenant_id, workspace_id, store_incarnation,
             authority_binding_json, generations_by_ref_json, token, issued_at, expires_at,
             expires_at_ms, released, released_at
           ) VALUES(?, ?, 'leased-snapshots-v2', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL)`,
        )
        .run(
          scopeKey,
          pinId,
          ctx.moduleId,
          ctx.scope.tenantId,
          ctx.scope.workspaceId,
          ctx.storeIncarnation,
          authorityBinding !== undefined ? JSON.stringify(authorityBinding) : null,
          JSON.stringify(generationsByRef),
          tokenValue,
          nowIso,
          expiresAt,
          expiresAtMs,
        );

      return Object.freeze({
        profile: 'leased-snapshots-v2' as const,
        pin: pinId,
        storeIncarnation: ctx.storeIncarnation,
        generations: Object.freeze({ ...generations }),
        expiresAt,
        boundaryToken: Object.freeze({ token: tokenValue }),
      });
    });
  }

  readPinnedV2(ctx: QualifiedAuthorityReadContext, pin: GenerationPinV2, view: string, key: string): Promise<string | null> {
    const scopeKey = this.host.scopeKey(ctx.moduleId, ctx.storeIncarnation, ctx.scope);
    return this.host.runReadWrite(ctx, [view], async () => {
      const row = this.#authenticV2Pin(scopeKey, ctx, pin);
      if (!row) throw new StorageDeniedError('Denied');

      const authorityBinding =
        row.authority_binding_json !== null ? (JSON.parse(row.authority_binding_json) as unknown) : undefined;
      const pinnedViews = [...new Set([...this.#pinnedViewsForRow(scopeKey, row), view])];
      await ctx.assertReadAuthority(pinnedViews, authorityBinding);
      this.host.checkBarriers(ctx.scope, pinnedViews);

      if (row.released_at !== null) {
        throw new StorageDeniedError('pin released', 'released');
      }
      const nowMs = this.#backendNowMs(ctx);
      if (nowMs >= Number(row.expires_at_ms)) {
        throw new StorageDeniedError('pin expired', 'expired');
      }
      const genId = this.#resolvePinnedGeneration(scopeKey, row, pin, view);
      if (genId === null) return null;
      const evidence = this.#readE1(scopeKey, genId);
      if (evidence?.retention === 'reclaimed' || evidence?.retention === 'disposed') {
        throw new StorageDeniedError('pinned generation is not retained', 'not-retained');
      }
      const meta = this.#readGenMeta(scopeKey, genId);
      if (!meta || meta.corrupted || meta.pointerVersion === null) {
        throw new Error(`storage integrity error: retained generation ${genId} payload missing`);
      }
      return this.#readGenValue(scopeKey, meta, key);
    });
  }

  releasePinV2(ctx: QualifiedAuthorityReadContext, pin: GenerationPinV2): Promise<void> {
    const scopeKey = this.host.scopeKey(ctx.moduleId, ctx.storeIncarnation, ctx.scope);
    return this.host.runReadWrite(ctx, [], async () => {
      const row = this.#authenticV2Pin(scopeKey, ctx, pin);
      if (!row) throw new StorageDeniedError('Denied');
      const authorityBinding =
        row.authority_binding_json !== null ? (JSON.parse(row.authority_binding_json) as unknown) : undefined;
      const pinnedViews = this.#pinnedViewsForRow(scopeKey, row);
      await ctx.assertReadAuthority(pinnedViews, authorityBinding);
      this.host.checkBarriers(ctx.scope, pinnedViews);
      if (row.released_at === null) {
        const releasedAt = new Date(this.#backendNowMs(ctx)).toISOString();
        this.host.engine.db
          .prepare('UPDATE cm_gen_pins SET released = 1, released_at = ? WHERE scope_key = ? AND pin = ?')
          .run(releasedAt, scopeKey, row.pin);
      }
    });
  }
}
