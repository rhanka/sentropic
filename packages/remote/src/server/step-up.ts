import { readFileSync } from 'node:fs';
import pg from 'pg';
import type { BrokerClock } from '../broker/protocol.ts';
import { systemClock } from '../broker/protocol.ts';
import type {
  ConsumedStepUpJtiRecord,
  StepUpBinding,
  StepUpConsumeRequest,
  StepUpConsumeResult,
  StepUpGatePort,
  StepUpProofErrorCode,
  StepUpPurpose,
} from '../ports/remote.ts';
import { isPasskeyFreshAcr } from '../ports/remote.ts';

/**
 * Schema DDL for single-use step-up proof consumption and durable control state.
 * Sourced directly from `packages/remote/deploy/sql/step-up-schema.sql`.
 */
export const stepUpJtiSchemaSql = (assets?: string) => readFileSync(
  assets ? assets + '/step-up-schema.sql' : new URL('../../deploy/sql/step-up-schema.sql', import.meta.url),
  'utf8',
).trim();

/**
 * Atomic single-use consumption: exactly one caller inserts a given `jti` and
 * receives a row back; every replay or concurrent race gets zero rows.
 */
export const stepUpJtiConsumeSql =
  'insert into remote.step_up_jti ' +
  '(jti, site_session_id, user_id, purpose, target_id, binding_kind, binding_value, consumed_at, expires_at) ' +
  'values ($1::uuid, $2, $3, $4, $5, $6, $7, $8::timestamptz, $9::timestamptz) ' +
  'on conflict (jti) do nothing ' +
  'returning jti';

export const stepUpJtiSchemaCheckSql =
  "select to_regclass('remote.step_up_jti') is not null as exists";

/**
 * Pruning goes through the restricted `SECURITY DEFINER` function, never
 * through a table `DELETE`: the application role holds `SELECT, INSERT` on
 * `remote.step_up_jti` and no `DELETE` (BRIEF-stp-monday-stepup.md §PostgreSQL
 * Schema). The function deletes only rows whose `expires_at` is past its own
 * retention window; it takes no argument, so a caller cannot widen it.
 */
export const stepUpJtiPruneSql = 'select remote.remote_purge_expired_stepup_jtis()';

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const queryTimeoutMs = 5_000;
const readinessCacheMs = 10_000;
const defaultMaxProofAgeSeconds = 300;
const authTimeClockSlackSec = 5;

export interface StepUpProof {
  readonly jti: string;
  readonly siteSessionId: string;
  readonly userId: string;
  readonly purpose: StepUpPurpose | string;
  readonly targetId: string;
  readonly expiresAtMs: number;
  /** Optional end of the consumed authorization (defaults to expiresAtMs). It bounds when control may start, never how long it lasts. */
  readonly authorizationExpiresAtMs?: number;
  readonly binding?: StepUpBinding;
  readonly meshId?: string;
  readonly tenantId?: string;
  /** Optional login JTI carried on the site session; reuse is rejected (SAT-03). */
  readonly loginJti?: string;
  /** Optional OIDC `auth_time` (epoch seconds) and step-up issue time (epoch ms). */
  readonly authTime?: number;
  readonly issuedAtMs?: number;
  /** Optional OIDC assurance claims checked when supplied by the proof source. */
  readonly acr?: string;
  readonly amr?: readonly string[];
}

/**
 * Port supplied by `@sentropic/auth-hono` 0.19.0 (or a test double) that reads
 * and verifies the minted step-up proof associated with a browser session.
 */
export interface StepUpProofSource {
  readProof(request: StepUpConsumeRequest): Promise<StepUpProof | null>;
  isAvailable?(): boolean | Promise<boolean>;
}

export interface StepUpJtiStore {
  /** Atomically consumes `jti` once; returns `true` only on the first insert. */
  consumeOnce(jti: string, expiresAtMs: number, record?: ConsumedStepUpJtiRecord): Promise<boolean>;
  /** Frozen `@sentropic/auth-hono@0.19.0` `StepUpJtiStore` adapter method. */
  markConsumed?(jti: string, record?: ConsumedStepUpJtiRecord): Promise<boolean>;
  schemaCompatible?(): boolean | Promise<boolean>;
  pruneExpired?(): Promise<number>;
  isReady(): boolean | Promise<boolean>;
  close?(): Promise<void>;
}

export type StepUpPool = Pick<pg.Pool, 'query'> & {
  end?(): Promise<void>;
  on?(event: 'error', listener: (error: Error) => void): unknown;
};

export interface PgStepUpJtiStoreOptions {
  readonly connectionString?: string;
  readonly pool?: StepUpPool;
  readonly now?: () => number;
  readonly log?: (message: string) => void;
}

export class PgStepUpJtiStore implements StepUpJtiStore {
  readonly #pool: StepUpPool;
  readonly #now: () => number;
  #readiness: { at: number; ready: Promise<boolean> } | undefined;

  constructor(options: PgStepUpJtiStoreOptions) {
    this.#pool = options.pool ?? new pg.Pool({
      ...(options.connectionString === undefined ? {} : { connectionString: options.connectionString }),
      max: 4,
      connectionTimeoutMillis: 2_000,
      query_timeout: queryTimeoutMs,
      statement_timeout: queryTimeoutMs,
    });
    const log = options.log ?? (() => {});
    // Discard the raw error object so a DSN never enters logs.
    this.#pool.on?.('error', () => log('Remote step-up pool error'));
    this.#now = options.now ?? Date.now;
  }

  isReady(): boolean | Promise<boolean> {
    const cached = this.#readiness;
    if (cached && this.#now() - cached.at < readinessCacheMs) return cached.ready;
    const ready = this.#probe();
    this.#readiness = { at: this.#now(), ready };
    return ready;
  }

  async schemaCompatible(): Promise<boolean> {
    try {
      const result = await this.#pool.query<{ exists?: boolean }>(stepUpJtiSchemaCheckSql);
      return result.rows[0]?.exists === true;
    } catch {
      this.#readiness = undefined;
      return false;
    }
  }

  async consumeOnce(
    jti: string,
    expiresAtMs: number,
    record?: ConsumedStepUpJtiRecord,
  ): Promise<boolean> {
    if (!uuidPattern.test(jti) || !Number.isFinite(expiresAtMs)) {
      throw new TypeError('Invalid step-up JTI or expiration');
    }
    const consumedAt = new Date(record?.consumedAtMs ?? this.#now()).toISOString();
    const expiresAt = new Date(record?.expiresAtMs ?? expiresAtMs).toISOString();
    try {
      const result = await this.#pool.query(stepUpJtiConsumeSql, [
        jti.toLowerCase(),
        record?.siteSessionId ?? null,
        record?.userId ?? null,
        record?.purpose ?? null,
        record?.targetId ?? null,
        record?.binding.kind ?? null,
        record?.binding.value ?? null,
        consumedAt,
        expiresAt,
      ]);
      return result.rows.length === 1;
    } catch (error) {
      this.#readiness = undefined;
      throw error;
    }
  }

  async markConsumed(jti: string, record?: ConsumedStepUpJtiRecord): Promise<boolean> {
    const expiresAtMs = record?.expiresAtMs ?? (this.#now() + 8 * 60 * 60_000);
    return this.consumeOnce(jti, expiresAtMs, record);
  }

  /**
   * Deletes the rows the restricted `remote_purge_expired_stepup_jtis()` function
   * considers expired, and returns how many it removed. Non-expired rows stay.
   */
  async pruneExpired(): Promise<number> {
    const result = await this.#pool.query(stepUpJtiPruneSql);
    const row = (result.rows?.[0] ?? undefined) as unknown;
    // A scalar `select` returns one unnamed column: read it positionally.
    const value = row !== null && typeof row === 'object'
      ? Object.values(row as Record<string, unknown>)[0]
      : row;
    const pruned = typeof value === 'number' ? value : Number(value);
    return Number.isSafeInteger(pruned) && pruned > 0 ? pruned : 0;
  }

  async close(): Promise<void> {
    await this.#pool.end?.();
  }

  async #probe(): Promise<boolean> {
    try {
      await this.#pool.query('select 1');
      return true;
    } catch {
      this.#readiness = undefined;
      return false;
    }
  }
}

/** Fail-closed proof source used until `@sentropic/auth-hono` 0.19.0 is wired. */
export function createUnavailableStepUpProofSource(): StepUpProofSource {
  return {
    isAvailable: () => false,
    readProof: async () => null,
  };
}

export interface LibraryStepUpConsumeOk {
  readonly ok: true;
  readonly jti: string;
  readonly expiresAtMs: number;
  readonly authorizationExpiresAtMs: number;
}

export type LibraryStepUpConsumeResult =
  | LibraryStepUpConsumeOk
  | { readonly ok: false; readonly code: StepUpProofErrorCode };

export interface StepUpGateOptions {
  readonly proofSource: StepUpProofSource;
  readonly jtiStore: StepUpJtiStore;
  readonly clock?: BrokerClock;
  /**
   * Oldest passkey authentication a proof may still be spent on, seconds. The
   * composition root passes `REMOTE_MAX_STEP_UP_PROOF_AGE`, the same value the
   * auth library mints the proof with.
   */
  readonly maxProofAgeSeconds?: number;
  /**
   * BLOCKER-5: when present, single-use consumption goes through the
   * library's `consumeStepUpProof` (prunes the live proof, records
   * consumption, creates the per-binding authorization so revocation is
   * meaningful). The shared `jtiStore` stays the single-use row behind the
   * library's `markConsumed`; the gate never inserts a second time.
   */
  readonly libraryConsume?: (request: StepUpConsumeRequest) => Promise<LibraryStepUpConsumeResult>;
  /**
   * Telemetry for diagnosable proof-shape refusals (e.g. a present proof
   * whose `jti` is not in UUID form). Never carries proof material.
   */
  readonly log?: (message: string) => void;
}

function validBinding(binding: StepUpBinding | undefined): binding is StepUpBinding {
  return binding !== undefined &&
    (binding.kind === 'connection' || binding.kind === 'pop-jkt') &&
    typeof binding.value === 'string' &&
    binding.value.length > 0;
}

/**
 * SAT-03 / §2.4: exactly one ACR wire value, compared by strict string
 * equality. The bare word `passkey-fresh` is a prose nickname: a proof
 * carrying it is refused like any other non-matching value.
 */
/**
 * MAJOR-6 / SAT-03 §2.4: the exact ACR wire value AND the hardware/user/MFA
 * methods are mandatory. A proof carrying a wrong value — or no value at all —
 * is a definitive refusal, never a pending poll: waiting can never make it
 * valid, and the library always surfaces both claims (verified at login and at
 * the step-up callback), so absence means a defective proof source.
 */
function proofAssurance(proof: StepUpProof): 'ok' | 'refused' {
  if (!isPasskeyFreshAcr(proof.acr)) return 'refused';
  const amr = proof.amr;
  if (!Array.isArray(amr)) return 'refused';
  const set = new Set(amr);
  if (!set.has('hwk') || !set.has('user') || !set.has('mfa')) return 'refused';
  return 'ok';
}

/**
 * MAJOR-6: tenant and mesh presence is mandatory. Either side defining the
 * claim requires both sides to carry the same value; a proof that cannot say
 * which tenant or mesh it authorizes is refused. The binding is server-derived
 * on every call site (validated above and bound at consumption), so an absent
 * proof binding is accepted — the gate grants exactly the request binding.
 */
function proofScopeMatches(proof: StepUpProof, request: StepUpConsumeRequest): boolean {
  if (proof.tenantId !== undefined || request.tenantId !== undefined) {
    if (proof.tenantId === undefined || proof.tenantId !== request.tenantId) return false;
  }
  if (proof.meshId !== undefined || request.meshId !== undefined) {
    if (proof.meshId === undefined || proof.meshId !== request.meshId) return false;
  }
  if (proof.binding !== undefined &&
      (proof.binding.kind !== request.binding.kind || proof.binding.value !== request.binding.value)) {
    return false;
  }
  return true;
}

export function createStepUpGate(options: StepUpGateOptions): StepUpGatePort {
  const clock = options.clock ?? systemClock;
  const maxProofAgeSeconds = options.maxProofAgeSeconds ?? defaultMaxProofAgeSeconds;
  return {
    isAvailable: () => options.proofSource.isAvailable?.() ?? true,

    async consumeStepUpProof(request: StepUpConsumeRequest): Promise<StepUpConsumeResult> {
      const effectiveBinding = request.binding;
      // The binding is server-derived on every call site: without it the gate
      // cannot say what the proof would authorize, so it refuses outright.
      if (!validBinding(effectiveBinding)) {
        return { ok: false, reason: 'step-up-target-mismatch' };
      }
      let proof: StepUpProof | null;
      try {
        proof = await options.proofSource.readProof(request);
      } catch {
        // MAJOR-6: a dead proof store is a terminal fail-closed outcome, never
        // an endless pending poll (§2.4 store unavailability).
        return { ok: false, reason: 'step-up-store-unavailable' };
      }
      if (!proof || !uuidPattern.test(proof.jti)) {
        if (proof) {
          // A proof is present but its `jti` is not in UUID form: pending
          // polls stay pending (never a terminal mismatch), and this line
          // distinguishes that from "user has not completed the ceremony
          // yet". No proof material is logged.
          try { options.log?.('Remote step-up proof present with unusable jti form'); } catch { /* Telemetry must not interrupt the gate. */ }
        }
        // NEW-MAJOR-1: never consume from the no-proof branch. The proof
        // source returns `null` whenever the library's latest proof is for
        // another purpose/target (the peek returns only the latest proof) or
        // the claims registry has no entry — both mean "no matching proof
        // yet", not a terminal mismatch. Consuming here would turn every
        // pending poll into a terminal `step-up-target-mismatch` whenever
        // any other live proof exists for the session, cancelling the polled
        // challenge, and would grant a proof the gate never evaluated
        // (no ACR/AMR, scope, or `auth_time` window check). Replay is
        // distinguished without consuming: the proof source surfaces the
        // previously seen proof for this exact target through the checked
        // path below, where library consumption must equal the evaluated
        // `jti` after every mandatory check. Pending stays pending.
        return { ok: false, reason: 'step-up-required' };
      }
      const normalizedJti = proof.jti.toLowerCase();
      // Reject reuse of the initial site login JTI (SAT-03).
      const loginJti = request.loginJti ?? proof.loginJti;
      if (loginJti && normalizedJti === loginJti.toLowerCase()) {
        return { ok: false, reason: 'step-up-already-consumed' };
      }
      // MAJOR-6: assurance and scope are mandatory and terminal. A present
      // proof with a wrong or absent claim can never become valid by waiting.
      if (proofAssurance(proof) !== 'ok') {
        return { ok: false, reason: 'step-up-target-mismatch' };
      }
      if (proof.purpose !== request.purpose ||
          proof.targetId !== request.targetId ||
          proof.siteSessionId !== request.siteSessionId ||
          proof.userId !== request.userId) {
        return { ok: false, reason: 'step-up-target-mismatch' };
      }
      if (!proofScopeMatches(proof, request)) {
        return { ok: false, reason: 'step-up-target-mismatch' };
      }
      const nowMs = clock.now();
      if (!Number.isFinite(proof.expiresAtMs) || proof.expiresAtMs <= nowMs) {
        return { ok: false, reason: 'step-up-expired' };
      }
      // MAJOR-6: `auth_time` presence is mandatory — a proof that cannot say
      // when the user authenticated is refused, not waited on.
      if (proof.authTime === undefined) {
        return { ok: false, reason: 'step-up-target-mismatch' };
      }
      {
        const nowSec = Math.floor(nowMs / 1000);
        if (!Number.isFinite(proof.authTime) ||
            proof.authTime > nowSec + authTimeClockSlackSec ||
            nowSec - proof.authTime > maxProofAgeSeconds) {
          return { ok: false, reason: 'step-up-expired' };
        }
        if (proof.issuedAtMs !== undefined) {
          const issuedSec = Math.floor(proof.issuedAtMs / 1000);
          if (proof.authTime < issuedSec - authTimeClockSlackSec) {
            return { ok: false, reason: 'step-up-expired' };
          }
        }
      }
      // BLOCKER-5: consume through the library so the live proof is pruned,
      // consumption is recorded and the per-binding authorization exists for
      // revocation. The library's `markConsumed` writes the same shared row.
      if (options.libraryConsume) {
        try {
          const lib = await options.libraryConsume(request);
          if (!lib.ok) return { ok: false, reason: lib.code };
          if (lib.jti.toLowerCase() !== normalizedJti) {
            return { ok: false, reason: 'step-up-target-mismatch' };
          }
          const grantExpiresAt = Math.min(
            lib.authorizationExpiresAtMs,
            proof.authorizationExpiresAtMs ?? proof.expiresAtMs,
          );
          return {
            ok: true,
            jti: normalizedJti,
            binding: effectiveBinding,
            expiresAtMs: grantExpiresAt,
            authorization: {
              jti: normalizedJti,
              binding: effectiveBinding,
              expiresAt: grantExpiresAt,
            },
          };
        } catch {
          return { ok: false, reason: 'step-up-store-unavailable' };
        }
      }
      const record: ConsumedStepUpJtiRecord = {
        siteSessionId: request.siteSessionId,
        userId: request.userId,
        purpose: request.purpose,
        targetId: request.targetId,
        binding: effectiveBinding,
        consumedAtMs: nowMs,
        expiresAtMs: proof.expiresAtMs,
      };
      let consumed: boolean;
      try {
        consumed = await options.jtiStore.consumeOnce(normalizedJti, proof.expiresAtMs, record);
      } catch {
        return { ok: false, reason: 'step-up-store-unavailable' };
      }
      if (!consumed) {
        return { ok: false, reason: 'step-up-already-consumed' };
      }
      const grantExpiresAt = proof.authorizationExpiresAtMs ?? proof.expiresAtMs;
      return {
        ok: true,
        jti: normalizedJti,
        binding: effectiveBinding,
        expiresAtMs: grantExpiresAt,
        authorization: {
          jti: normalizedJti,
          binding: effectiveBinding,
          expiresAt: grantExpiresAt,
        },
      };
    },
  };
}
