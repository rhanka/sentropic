import { randomUUID } from "node:crypto";
import {
  MutationLockUnavailableError,
  mutationLockAsync,
  withWriterMutation,
  withWriterMutationAsync,
  writerDirectory
} from "../handover/mutation.js";
import {
  accessSync, appendFileSync, constants,
  createReadStream,
  openSync, closeSync, fstatSync, fsyncSync, readSync,
  existsSync,
  mkdirSync,
  promises as fsPromises,
  readFileSync,
  readdirSync,
  renameSync,
  lstatSync, statSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { createInterface } from "node:readline";
import { dirname, join } from "node:path";

import type {
  H2AActorRegistration,
  H2AArtifactKind,
  H2AEnvelope,
  H2ANegotiationRecord,
  H2ARole,
  H2ASignature
} from "../../types.js";
import type { H2AOrgMembershipGrant } from "../../org.js";
import type { H2ASubagentBinding } from "../../subagents.js";
import type { H2AJournalEntry, H2AJournalPayload } from "../../journal.js";
import type { H2ADecisionDossier, H2APresenterBias } from "../../decision-dossier.js";
import type { H2ADeclarationInteret, H2APostureConflitResult } from "../../conflit-interet.js";
import type { H2APostureConfianceResult } from "../../confiance.js";
import { H2A_ARTIFACT_KINDS } from "../../types.js";
import { H2A_AUTHORITY_MATRIX, canSignArtifactKind } from "../../authority.js";
import { H2A_DECLARATION_INTERET_BODY_KIND, derivePostureConflit, isH2ADeclarationInteret } from "../../conflit-interet.js";
import { H2A_DEFAULT_MAX_SKEW_MS } from "../../replay.js";
import { appendJournalEntry, createJournalEntry, verifyJournalChain, verifyJournalEntryStep } from "../../journal.js";
import { assertValidNegotiationState } from "../../negotiation.js";
import { computeHash } from "../../canonical.js";
import { deriveDecisionDossier as deriveDecisionDossierCore, evaluatePresenterBias } from "../../decision-dossier.js";
import { derivePostureConfiance as derivePostureConfianceCore } from "../../confiance.js";
import { isH2AEnvelope, validateH2AEnvelope } from "../../envelope.js";
import { validateSubagentBinding } from "../../subagents.js";
import { verifyCanonical } from "../../signature.js";

import { MCP_IDENTITY_TIMEOUT_MS } from '../mcp/identity-state.js';
import { createDiagnosticWriter, diagnosticIsTTY } from '../mcp/diagnostic-log.js';

import { consentPairId, isConsentId, projectConsent, verified, evidence, instant, DRIVE_CONSENT_LIMIT, type ConsentProjection, type ConsentDecision } from '../drive/consent.js';
import { authorizeDrive, type H2ADriveAuthorizeResult, type H2ADriveInstructionPayload } from '../drive/index.js';
import { LockTimeoutError, withLocksAsync, withLockSync, type LockObservation } from "./locks.js";
import { withLeaseSync } from "./lease.js";
import { getActiveMcpTrace } from "../mcp/phase-trace.js";
import { appendLaunchRow, launchLookupKey, lookupLaunchRows } from "./launch-index.js";
import {
  inboxDir,
  inboxDirRaw,
  isHostQualifiedAddress,
  localStorePaths,
  negotiationDir,
  negotiationJournalFile,
  outboxDir,
  outboxDirRaw,
  resolveRecipient,
  resolveSendRecipient,
  safePathSegment,
  type LocalStorePaths
} from "./paths.js";
import { hasLivePresenceOwner, listPresence, listRecipientEvidence } from "./presence.js";
import {
  H2A_STORE_SCHEMA_FILE,
  H2A_STORE_SCHEMA_VERSION,
  StoreSchemaMismatchError,
  readCliPackageVersion,
  type H2AStoreSchemaSentinel
} from "./schema.js";
import { type H2AIdentityAlias, listIdentityAliases, legacyAliasOwner, mergeInboxDedup, readIdentityAliasLog } from "../identity/migration.js";

export interface CreateLocalStoreOptions {
  root: string;
  /** Emit every consent verification measurement (MCP server); CLI defaults to alerts only. */
  alwaysEmitConsentBudget?: boolean;
  /** Consent telemetry sink; defaults to console.error off-TTY and discards on a TTY. */
  consentTelemetry?: (line: string) => void;
  /** Start full consent history maintenance on the first periodic pass. */
  deferConsentHistoryVerification?: boolean;
  /** Skip initial consent history verification and the 60s maintenance timer (for short-lived throwaway stores that never call consentTransaction). */
  disableConsentHistoryMaintenance?: boolean;
  /**
   * Timeout (ms) for acquiring any per-store advisory file lock. Defaults to
   * 5000. Tests use a much smaller value to exercise the timeout path
   * without slowing the suite. DEC-036.
   */
  lockTimeoutMs?: number;
  /**
   * Read-only escape hatch: if the on-disk `.h2a-schema.json` declares a
   * version we don't recognize, proceed anyway with a stderr warning. Never
   * rewrites the sentinel. Intended for inspection tooling. DEC-036.
   */
  allowVersionMismatch?: boolean;
  /**
   * Locking strategy for critical sections (DEC-066):
   * - `"pid"` (default) — same-machine advisory lock with PID-staleness
   *   recovery (DEC-036). Zero-config, correct for the common single-machine
   *   case.
   * - `"lease"` — time-based lease lock (DEC-065) safe across hosts/Pods on a
   *   shared ReadWriteMany store (Scenario B of DEC-056). No PID assumption.
   */
  lockMode?: "pid" | "lease";
  /**
   * Lease duration (ms) when `lockMode === "lease"`. Must exceed the longest
   * critical section plus inter-host clock skew. Default 30000.
   */
  leaseMs?: number;
  /**
   * L2: when `false`, DO NOT create the store layout — no directory, no schema
   * sentinel, no empty `instances.jsonl`. An existing sentinel is still read and
   * validated; an absent root simply yields empty reads (a genuinely unreadable
   * file is NOT flattened to an empty list). Used by the MCP transport so
   * `initialize` / `tools/list` / `h2a_identity_status` and every read-only tool
   * answer on a read-only or not-yet-created root, before identity is ready.
   * Default `true` (unchanged behavior for every existing caller).
   */
  initialize?: boolean;
  /**
   * L2: when `true`, every mutating method refuses with a typed
   * `StorageReadonlyError` ("storage_readonly") instead of attempting a write.
   * Registry reads report a torn snapshot without taking a lock. Default `false`.
   */
  readOnly?: boolean;
  /** Pin registry reads to this read-only store's lifetime and suppress its diagnostics. */
  registrySnapshot?: boolean;
  /**
   * L2: cap for synchronous advisory-lock waits on the central event loop
   * (default undefined for CLI; 25 ms on the central sharedStore).
   */
  centralEventLoopMaxSyncWaitMs?: number;
}

/** L2: a mutator refused because the store was opened read-only. */
export class StorageReadonlyError extends Error {
  readonly code = "storage_readonly";
  constructor(operation: string) {
    super(`storage_readonly: ${operation} refused on a read-only store`);
    this.name = "StorageReadonlyError";
  }
}

/**
 * An append-only audit event for a subagent (DEC-071). Distinct from the
 * parent fan-in (DEC-070), which reflects *current* inbox state: the audit log
 * is the permanent history of what happened to a subagent and survives an
 * inbox pop.
 */
export interface H2ASubagentAuditEvent {
  subagent: string;
  type: "registered" | "routed" | "revoked";
  at: string;
  envelopeId?: string;
  mailbox?: "inbox" | "outbox";
  reason?: string;
}

export type H2ASubagentStatus = "active" | "revoked";

/**
 * An append-only keyring event for an instance (DEC-078). Keys can be added
 * (and, from DEC-079, revoked) without rewriting the append-only instance
 * registration, enabling key rotation: add a new key, both verify during the
 * overlap, then revoke the old one.
 */
export interface H2AKeyEvent {
  instance: string;
  publicKey: string;
  type: "added" | "revoked";
  at: string;
}

// DEC-089: an append-only record of a coordinated NHI offboarding — what the
// decommission revoked, for the auditor (NHI1). The revocations themselves live
// in keys.jsonl / subagent-audit.jsonl; this is the single "offboarded at T" mark.
export interface H2AOffboardTombstone {
  instance: string;
  reason?: string;
  revokedKeys: number;
  revokedSubagents: string[];
  at: string;
}

export interface H2ADerivedDecisionDossier {
  negotiationId: string;
  dossier: H2ADecisionDossier;
  dossierHash: string;
  presenterBias?: H2APresenterBias;
  advisoryEvent?: H2AJournalEntry<unknown>;
}

export interface H2ANegotiationJournalTail { count: number; last?: H2AJournalEntry<unknown>; }

type InboxGroups = Map<string, { file: string; bytes: Buffer; envelope: H2AEnvelope }[]>;

// Several stores in the same process can observe the same damaged log.
let lastAliasDiagnostic: { line: string; at: number } | undefined;
function reportAliasRows({ recovered, skipped }: { recovered: number; skipped: number }): void {
  if (!recovered && !skipped) {
    lastAliasDiagnostic = undefined;
    return;
  }
  const line = `[h2a] inbox scan recovered_alias_rows=${recovered} skipped_alias_rows=${skipped}\n`;
  const at = Date.now();
  if (lastAliasDiagnostic?.line === line && at - lastAliasDiagnostic.at < 3_600_000) return;
  lastAliasDiagnostic = { line, at };
  createDiagnosticWriter(process.stderr)(line);
}

export interface LocalStore {
  paths: LocalStorePaths;
  readDriveConsentChain(from: string, to: string): H2AJournalEntry<unknown>[];
  findDriveConsent(from: string, to: string, now?: number): ConsentProjection;
  recordDriveConsentEnvelope(event: H2AJournalPayload<unknown>, now?: number): ConsentProjection;
  commitDriveConsentAdmission(payload: H2ADriveInstructionPayload, signature: H2ASignature, now?: number): H2ADriveAuthorizeResult | {ok:false;reason:"replayed" | "bad-signature"};
  registerInstance(reg: H2AActorRegistration): void;
  listInstances(): H2AActorRegistration[];
  findInstance(id: string): H2AActorRegistration | undefined;
  addInstanceKey(instanceId: string, publicKeyPem: string): void;
  listInstanceKeys(instanceId: string): string[];
  listKeyEvents(): H2AKeyEvent[];
  revokeInstanceKey(instanceId: string, publicKeyPem: string): void;
  /** DEC-109 org provisioning: append a role/scope membership grant (keyed-only). */
  grantOrgMembership(grant: H2AOrgMembershipGrant): void;
  listOrgMembership(): H2AOrgMembershipGrant[];
  offboardInstance(instanceId: string, reason?: string): H2AOffboardTombstone;
  listOffboards(): H2AOffboardTombstone[];
  registerSubagent(binding: H2ASubagentBinding): void;
  listSubagents(): H2ASubagentBinding[];
  findSubagent(id: string): H2ASubagentBinding | undefined;
  listSubagentsOf(parentInstance: string): H2ASubagentBinding[];
  openNegotiation(record: H2ANegotiationRecord): H2ANegotiationRecord;
  readNegotiation(id: string): H2ANegotiationRecord | undefined;
  updateNegotiationStatus(
    id: string,
    status: H2ANegotiationRecord["status"]
  ): H2ANegotiationRecord;
  appendNegotiationEvent<TBody = unknown>(
    negotiationId: string,
    payload: H2AJournalPayload<TBody>
  ): H2AJournalEntry<TBody>;
  readNegotiationJournal(negotiationId: string): H2AJournalEntry<unknown>[];
  readNegotiationJournalTail(negotiationId: string): H2ANegotiationJournalTail;
  declareConflitInteret(
    negotiationId: string,
    declaration: H2ADeclarationInteret,
    options?: { eventId?: string }
  ): H2AJournalEntry<H2ADeclarationInteret>;
  derivePosturesConflit(negotiationId: string): H2APostureConflitResult[];
  deriveDecisionDossier(
    negotiationId: string,
    options?: { presenter?: string; advisoryGate?: boolean; eventId?: string }
  ): H2ADerivedDecisionDossier;
  derivePostureConfiance(negotiationId: string): H2APostureConfianceResult;
  stabilizeNegotiation(
    negotiationId: string,
    options?: { eventId?: string }
  ): {
    record: H2ANegotiationRecord;
    artifactHash: string;
    signers: string[];
    finalEvent: H2AJournalEntry<unknown>;
    advisoryEvents: H2AJournalEntry<unknown>[];
    artifactPath: string;
  };
  putInboxMessage(actor: string, envelope: H2AEnvelope): void;
  /** #917 RC-2: async twin of putInboxMessage for event-loop owners (central drain). */
  putInboxMessageAsync?(actor: string, envelope: H2AEnvelope): Promise<void>;
  readInbox(actor: string): H2AEnvelope[];
  scanInboxGroups(actor: string): InboxGroups;
  inboxRevision(actor: string): number;
  popInboxMessage(actor: string, envelopeId: string): H2AEnvelope | undefined;
  putOutboxMessage(actor: string, envelope: H2AEnvelope): void;
  readOutbox(actor: string): H2AEnvelope[];
  routeToSubagent(
    subagentId: string,
    envelope: H2AEnvelope,
    mailbox?: "inbox" | "outbox"
  ): void;
  readSubagentInboxes(
    parentInstance: string
  ): Array<{ subagent: string; envelopes: H2AEnvelope[] }>;
  readSubagentAudit(subagentId: string): H2ASubagentAuditEvent[];
  readSubagentAuditOf(parentInstance: string): H2ASubagentAuditEvent[];
  subagentStatus(subagentId: string): H2ASubagentStatus;
  revokeSubagent(subagentId: string, reason?: string): void;
  /**
   * L2: pre-acquire `.mutation.lock` and target `locks.ts` advisory locks
   * asynchronously in canonical order around a synchronous local tool handler.
   */
  acquireMutationLocksForToolAsync?<T>(
    toolName: string,
    args: Record<string, unknown> | undefined,
    fn: () => T,
    options?: { timeoutMs?: number; signerInstance?: string; signal?: AbortSignal }
  ): Promise<T>;
}

function ensureDir(path: string): void {
  mkdirSync(path, { recursive: true });
}

/**
 * Compute the immutable on-disk target for a stabilized artifact (DEC-031, DEC-033).
 * `CONTRACT`/`POLICY`/`ENGAGEMENT` get their own subtree keyed by `artifact.id`;
 * anything else (AMENDMENT/MANDATE/AUTHORITY/ENFORCEMENT_PLAN/unknown) falls
 * back to `<root>/artifacts/<artifactHash>.json` so write-once semantics still
 * apply (DEC-033).
 */
function resolveStabilizedArtifactPath(
  paths: LocalStorePaths,
  artifact: unknown,
  artifactHash: string
): string {
  const a = (typeof artifact === "object" && artifact !== null
    ? (artifact as { kind?: unknown; id?: unknown })
    : {});
  const kind = typeof a.kind === "string" ? a.kind : undefined;
  const id = typeof a.id === "string" ? a.id : undefined;

  // DEC-062: sanitize ids through safePathSegment so Windows mkdir
  // accepts them (`nego:codex` would otherwise be a forbidden path).
  if (kind === "CONTRACT" && id) {
    return join(paths.contracts, safePathSegment(id), "contract.json");
  }
  if (kind === "POLICY" && id) {
    return join(paths.policies, `${safePathSegment(id)}.json`);
  }
  if (kind === "ENGAGEMENT" && id) {
    return join(paths.engagements, safePathSegment(id), "charter.json");
  }
  // Fallback: hash-addressed under <root>/artifacts/. We replace ":" so the
  // canonical "sha256:<hex>" prefix maps to a portable filename.
  const safeHash = artifactHash.replace(/:/g, "_");
  return join(paths.artifacts, `${safeHash}.json`);
}

function ensureLayout(paths: LocalStorePaths): void {
  ensureDir(paths.root);
  ensureDir(paths.registry);
  ensureDir(paths.contracts);
  ensureDir(paths.policies);
  ensureDir(paths.engagements);
  ensureDir(paths.artifacts);
  ensureDir(paths.negotiations);
  ensureDir(paths.inbox);
  ensureDir(paths.outbox);
}

export class RegistryReadInterruptedError extends Error {}

function readJsonl<T>(file: string): T[] {
  if (!existsSync(file)) return [];
  const content = readFileSync(file, "utf8");
  if (content.length === 0) return [];
  const lines = content.split("\n");
  const out: T[] = [];
  for (const line of lines) {
    if (line.length === 0) continue;
    out.push(JSON.parse(line) as T);
  }
  return out;
}

function appendJsonl(file: string, value: unknown): void {
  appendFileSync(file, `${JSON.stringify(value)}\n`, { encoding: "utf8" });
}

/**
 * Initialize or validate the schema sentinel for a store root (DEC-036).
 * Returns silently on success; throws `StoreSchemaMismatchError` if the
 * on-disk version is unknown and `allowVersionMismatch` is false.
 */
function ensureSchemaSentinel(
  root: string,
  options: { allowVersionMismatch: boolean; create?: boolean; quiet?: boolean }
): void {
  const sentinelPath = join(root, H2A_STORE_SCHEMA_FILE);
  if (options.create !== false && !existsSync(sentinelPath)) {
    const payload: H2AStoreSchemaSentinel = {
      version: H2A_STORE_SCHEMA_VERSION,
      createdAt: new Date().toISOString(),
      createdBy: readCliPackageVersion()
    };
    // Atomic create, not a plain writeFileSync: on a fresh store root several
    // concurrent processes (e.g. the F2 mixed sync-CLI + async-MCP writer
    // burst) all pass the existsSync check together, and the first writer's
    // truncate-then-write is observable mid-write by the others — an empty
    // or partial JSON read lands here as StoreSchemaMismatchError
    // "<unparseable>". A pid-suffixed temp file in the SAME directory plus
    // rename(2) is atomic: a reader either sees no file or the complete
    // sentinel, never a torn one. Losers of the create race overwrite the
    // winner with equivalent content, which is idempotent.
    const tmpPath = `${sentinelPath}.${process.pid}.tmp`;
    writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    renameSync(tmpPath, sentinelPath);
    return;
  }

  let parsed: Partial<H2AStoreSchemaSentinel>;
  try {
    parsed = JSON.parse(readFileSync(sentinelPath, "utf8")) as Partial<H2AStoreSchemaSentinel>;
  } catch (err) {
    throw new StoreSchemaMismatchError(
      "<unparseable>",
      H2A_STORE_SCHEMA_VERSION,
      root
    );
  }
  const found = typeof parsed.version === "string" ? parsed.version : "<missing>";
  if (found === H2A_STORE_SCHEMA_VERSION) return;

  if (options.allowVersionMismatch) {
    if (!options.quiet) process.stderr.write(
      `h2a store: schema version mismatch at ${root} (found "${found}", expected "${H2A_STORE_SCHEMA_VERSION}"); proceeding read-only because allowVersionMismatch=true (DEC-036)\n`
    );
    return;
  }
  throw new StoreSchemaMismatchError(found, H2A_STORE_SCHEMA_VERSION, root);
}

/**
 * Resolve the effective lock strategy (DEC-066 / DEC-067). Explicit option
 * wins; otherwise fall back to `H2A_LOCK_MODE` env so a K8s tenant Deployment
 * (Scenario B) can turn on the lease lock for every store-creation site —
 * `mcp-serve` and the one-shot CLI verbs — without threading a flag through
 * each call. Unknown env values fall through to the `"pid"` default.
 */
function resolveLockMode(
  explicit: CreateLocalStoreOptions["lockMode"]
): "pid" | "lease" {
  if (explicit) return explicit;
  const env = process.env.H2A_LOCK_MODE;
  return env === "lease" || env === "pid" ? env : "pid";
}

/** Read `H2A_LEASE_MS` env as a positive integer, else undefined (DEC-067). */
function envLeaseMs(): number | undefined {
  const raw = process.env.H2A_LEASE_MS;
  if (!raw) return undefined;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

const SHARED_CONSENT_CACHE_MAX = 256;
type SharedConsentCacheEntry = {
  stamp: string; entries: H2AJournalEntry<unknown>[];
  last?: H2AJournalEntry<unknown>; high: number; admissions: Map<string, number>;
};
const sharedConsentCache = new Map<string, SharedConsentCacheEntry>();
function cacheConsentIndex(key: string, index: SharedConsentCacheEntry): void {
  if (!sharedConsentCache.has(key) && sharedConsentCache.size >= SHARED_CONSENT_CACHE_MAX) {
    const oldest = sharedConsentCache.keys().next().value;
    if (oldest !== undefined) sharedConsentCache.delete(oldest);
  }
  sharedConsentCache.set(key, {
    stamp: index.stamp, entries: [...index.entries], last: index.last,
    high: index.high, admissions: new Map(index.admissions)
  });
}

// Keep the timer outside the store closure so it cannot keep a dead store alive.
function scheduleConsentMaintenance(
  historyRef: WeakRef<{ verifyAsync(ms: number): Promise<void> }>,
  telemetry: (line: string) => void
): void {
  const historyTimer = setInterval(() => {
    const maintenance = historyRef.deref();
    if (maintenance) {
      void maintenance.verifyAsync(8).catch((error) => {
        telemetry(JSON.stringify({
          event: "drive-consent.verification-error",
          stage: "timer",
          code: (error as NodeJS.ErrnoException)?.code ?? null,
          message: error instanceof Error ? error.message : String(error)
        }));
      });
    } else {
      clearInterval(historyTimer);
    }
  }, 60_000);
  historyTimer.unref();
}

export function createLocalStore(options: CreateLocalStoreOptions): LocalStore {
  const paths = localStorePaths(options.root);
  const initialize = options.initialize !== false;
  const readOnly = options.readOnly === true;
  const registrySnapshot = readOnly && options.registrySnapshot === true;
  if (initialize && !readOnly) {
    withWriterMutation(paths.root, "registry", () => {
    ensureLayout(paths);
    ensureSchemaSentinel(paths.root, {
      allowVersionMismatch: options.allowVersionMismatch === true
    });
    if (!existsSync(paths.instances)) {
      writeFileSync(paths.instances, "", { flag: "a" });
    }
    });
  } else {
    // Non-initializing open (L2): create nothing. Only VALIDATE a sentinel that
    // already exists — an incompatible one still fails closed (an unsupported
    // schema is a refusal, never a silent write); an absent one is left absent.
    if (existsSync(join(paths.root, H2A_STORE_SCHEMA_FILE))) {
      ensureSchemaSentinel(paths.root, {
        allowVersionMismatch: options.allowVersionMismatch === true,
        create: !readOnly,
        quiet: registrySnapshot
      });
    }
  }
  // L2 defense-in-depth: a mutator on a read-only store refuses with a typed
  // error rather than surfacing a raw EROFS from deep in an append.
  function assertWritable(operation: string): void {
    if (readOnly) throw new StorageReadonlyError(operation);
  }

  const lockTimeoutMs = options.lockTimeoutMs ?? 5000;
  const centralEventLoopMaxSyncWaitMs = options.centralEventLoopMaxSyncWaitMs;
  const lockMode = resolveLockMode(options.lockMode);
  const leaseMs = options.leaseMs ?? envLeaseMs() ?? 30000;
  const lockOpts =
    lockMode === "lease"
      ? { timeoutMs: lockTimeoutMs, leaseMs }
      : { timeoutMs: lockTimeoutMs };

  // DEC-066: route every critical section through the chosen strategy. `pid`
  // is the same-machine default (DEC-036); `lease` is the cross-host primitive
  // (DEC-065) for a shared RWX store. Both share the `(path, fn, opts)` shape;
  // the lease handle arg is simply ignored by the store's sync sections.
  // L0 passive lock instrumentation: forward the primitive's observations to
  // the ambient MCP trace (logical lock id only — never the owner payload).
  // Undefined trace → no observe callback is attached and behaviour is byte-for
  // -byte identical to before. Detailed-gated so a normal CLI run adds nothing.
  function lockObserver(): ((event: LockObservation) => void) | undefined {
    const trace = getActiveMcpTrace();
    if (!trace?.detailed) return undefined;
    return (event) => {
      trace.phase(`lock_${event.event}`, {
        tool: event.lock,
        ...(event.waitMs !== undefined ? { waitMs: event.waitMs } : {}),
        ...(event.holdMs !== undefined ? { holdMs: event.holdMs } : {})
      });
    };
  }

  function lock<T>(
    lockPath: string,
    fn: () => T,
    opts: typeof lockOpts & { reclaimStale?: boolean }
  ): T {
    const effectiveOpts =
      centralEventLoopMaxSyncWaitMs !== undefined
        ? {
            ...opts,
            timeoutMs: Math.min(opts.timeoutMs, centralEventLoopMaxSyncWaitMs),
            pollMs: Math.min(10, centralEventLoopMaxSyncWaitMs)
          }
        : opts;
    const run = fn;
    if (lockMode === "lease") return withLeaseSync(lockPath, run, effectiveOpts);
    const observe = lockObserver();
    return withLockSync(lockPath, run, observe ? { ...effectiveOpts, observe } : effectiveOpts);
  }

  const registryLock = join(paths.registry, ".lock");

  function readRegistryRows<T>(file: string): T[] {
    const interrupted = (): RegistryReadInterruptedError => new RegistryReadInterruptedError(`Concurrent write interrupted registry/${file === paths.instances ? "instances.jsonl" : "keys.jsonl"} read`); const parseSnapshot = (fenced: boolean): T[] => { if (!existsSync(file)) return []; const lines = readFileSync(file, "utf8").split("\n").filter((line) => line.length > 0); return lines.map((line, index) => { try { return JSON.parse(line) as T; } catch (error) { if (!fenced && index === lines.length - 1) throw interrupted(); throw error; } }); }; // any syntax error on the last line only: fenced reparse below keeps it permanent if it subsists
    try { return parseSnapshot(false); } catch (error) {
      if (readOnly || !(error instanceof RegistryReadInterruptedError)) throw error;
      try { return lock(registryLock, () => parseSnapshot(true), { ...lockOpts, timeoutMs: 0, reclaimStale: false }); }
      catch (locked) { if (locked instanceof LockTimeoutError) throw interrupted(); throw locked; }
    }
  }
  const negotiationLock = (id: string): string => join(negotiationDir(paths, id), ".lock");
  const inboxLock = (actor: string): string => join(inboxDir(paths, actor), ".lock");
  const outboxLock = (actor: string): string => join(outboxDir(paths, actor), ".lock");

  function resolveConductorRemoteTarget(
    args: Record<string, unknown> | undefined
  ): string | undefined {
    if (typeof args?.remote === "string" && args.remote.length > 0) {
      return args.remote;
    }
    const sessions = listPresence(paths.root);
    const remoteSessions = sessions.filter(
      (s) => s.host === "remote" || (s.instance && s.instance.startsWith("remote:"))
    );
    if (remoteSessions.length === 0) return undefined;
    const withPane = remoteSessions.filter((s) => s.launchContext?.tmux?.pane);
    return (withPane.length > 0 ? withPane[0] : remoteSessions[0])?.instance;
  }

  function resolveInboxLockTarget(action: "put" | "pop", rawInstance: string): string | undefined {
    const liveSessions = listPresence(paths.root);
    const registeredIds = listInstances().map((i) => i.instance ?? i.id);
    const resolution = resolveRecipient({
      target: rawInstance,
      liveInstances: liveSessions,
      registeredInstances: registeredIds,
      ...(action === "pop" ? { operation: "read" as const } : {})
    });
    if (resolution.kind === "refuse" || resolution.kind === "list") return undefined;
    const recipient = resolution.kind === "deliver-resolved" ? resolution.recipient : rawInstance;
    if (action === "put" && !isHostQualifiedAddress(recipient)) return undefined;
    return recipient;
  }

  function resolveSendLockTarget(rawTo: string): string | undefined {
    const requestedRecipient = rawTo.trim();
    if (!requestedRecipient || requestedRecipient.includes("\0")) return undefined;
    const live = listPresence(paths.root).filter((session) => hasLivePresenceOwner(session));
    const { resolution, recipient } = resolveSendRecipient(
      requestedRecipient, listInstances(), live, true, () => listRecipientEvidence(paths.root)
    );
    if (resolution.kind === "refuse" || resolution.kind === "list") return undefined;
    return isHostQualifiedAddress(recipient) ? recipient : undefined;
  }

  function resolveToolMutationLocks(
    toolName: string,
    args: Record<string, unknown> | undefined,
    signerInstance?: string
  ): { domain: string; lockPaths: string[] } {
    const str = (v: unknown): string | undefined =>
      typeof v === "string" && v.length > 0 ? v : undefined;
    switch (toolName) {
      case "h2a_register_instance":
      case "h2a_nhi_offboard":
        return { domain: "registry", lockPaths: [registryLock] };
      case "h2a_open_negotiation": {
        const rec = args?.record as { id?: unknown } | undefined;
        const id = str(rec?.id);
        return { domain: "negotiations", lockPaths: id ? [negotiationLock(id)] : [] };
      }
      case "h2a_append_journal":
      case "h2a_offer":
      case "h2a_counteroffer":
      case "h2a_sign":
      case "h2a_stabilize":
      case "h2a_attest_comprehension":
      case "h2a_declare_conflit_interet":
      case "h2a_escalate": {
        const id = str(args?.negotiationId);
        return { domain: "negotiations", lockPaths: id ? [negotiationLock(id)] : [] };
      }
      case "h2a_drive_consent_request":
      case "h2a_drive_consent_respond":
      case "h2a_drive_consent_cosign":
      case "h2a_drive_consent_revoke": {
        const lockPaths = [registryLock];
        const from = toolName === "h2a_drive_consent_request" ? str(signerInstance) : str(args?.from);
        const to = toolName === "h2a_drive_consent_respond" ? str(signerInstance) : str(args?.to);
        if (from && to && findInstance(from) && findInstance(to)) {
          lockPaths.push(negotiationLock(consentPairId(from, to)));
        }
        return { domain: "consent", lockPaths };
      }
      case "h2a_inbox": {
        const action = str(args?.action);
        if (action === "put" || action === "pop") {
          const rawInst = str(args?.instance);
          const recipient = rawInst ? resolveInboxLockTarget(action, rawInst) : undefined;
          return { domain: "inbox", lockPaths: recipient ? [inboxLock(recipient)] : [] };
        }
        return { domain: "inbox", lockPaths: [] };
      }
      case "h2a_send": {
        const rawTo = str(args?.to);
        const recipient = rawTo ? resolveSendLockTarget(rawTo) : undefined;
        const lockPaths = recipient ? [inboxLock(recipient)] : [];
        // #917 RC-2 item 3: pre-acquire the signer outbox lock too, so any
        // outbox write inside the handler bypasses the sync Atomics.wait path.
        const signer = str(signerInstance);
        if (signer && recipient) lockPaths.push(outboxLock(signer));
        return { domain: "inbox", lockPaths };
      }
      case "h2a_conductor_launch": {
        if (!args?.confirm) return { domain: "inbox", lockPaths: [] };
        const remote = resolveConductorRemoteTarget(args);
        return { domain: "inbox", lockPaths: remote ? [inboxLock(remote)] : [] };
      }
      case "h2a_blockage_raise":
      case "h2a_blockage_resolve":
        return { domain: "blockage", lockPaths: [] };
      default:
        return { domain: "store", lockPaths: [] };
    }
  }

  async function acquireMutationLocksForToolAsync<T>(
    toolName: string,
    args: Record<string, unknown> | undefined,
    fn: () => T,
    opts?: { timeoutMs?: number; signerInstance?: string; signal?: AbortSignal }
  ): Promise<T> {
    const timeoutMs = opts?.timeoutMs ?? lockTimeoutMs;
    const signal = opts?.signal;
    const { domain, lockPaths } = resolveToolMutationLocks(toolName, args, opts?.signerInstance);
    if (lockPaths.length === 0 || lockMode === "lease") {
      return withWriterMutationAsync(paths.root, domain, fn, { timeoutMs, label: toolName, signal });
    }
    if (!readOnly) {
      for (const lp of lockPaths) {
        ensureDir(dirname(lp));
      }
    }
    let consentWarmId: string | undefined;
    let consentWarmStamp: string | undefined;
    if (domain === "consent") {
      const from = toolName === "h2a_drive_consent_request" ? opts?.signerInstance : (typeof args?.from === "string" ? args.from : undefined);
      const to = toolName === "h2a_drive_consent_respond" ? opts?.signerInstance : (typeof args?.to === "string" ? args.to : undefined);
      if (from && to) {
        consentWarmId = consentPairId(from, to);
        try { consentWarmStamp = consentIndex(consentWarmId, Date.now()).stamp; } catch { /* surface under fn */ }
      }
    }
    const deadline = performance.now() + timeoutMs;
    const observe = lockObserver();
    let lastRefusal: MutationLockUnavailableError | undefined;
    while (true) {
      const remaining = Math.max(1, Math.ceil(deadline - performance.now()));
      const attempt = await withLocksAsync(
        lockPaths,
        async () => {
          if (consentWarmId !== undefined && consentWarmStamp !== undefined && consentStamp(consentWarmId) !== consentWarmStamp) {
            throw new Error("consent-unavailable: journal changed before admission");
          }
          try {
            const value = await withWriterMutationAsync(paths.root, domain, fn, { nonBlocking: true, label: toolName, signal });
            return { ok: true as const, value };
          } catch (error) {
            if (error instanceof MutationLockUnavailableError || (error as { code?: string })?.code === "mutation_lock_unavailable") {
              // Keep the last refusal's diagnosis: holder/holderAgeMs/source must
              // survive the retry loop instead of flattening to a bare code.
              return { ok: false as const, refusal: error as MutationLockUnavailableError };
            }
            throw error;
          }
        },
        observe ? { timeoutMs: remaining, observe } : { timeoutMs: remaining }
      );
      if (attempt.ok) return attempt.value;
      lastRefusal = attempt.refusal;
      const waitRemaining = deadline - performance.now();
      if (waitRemaining <= 0) {
        throw lastRefusal ?? new MutationLockUnavailableError({ status: 1, signal: null, source: "request-budget" });
      }
      const wdir = writerDirectory(paths.root);
      if (existsSync(wdir)) {
        // Sleep in the kernel on .mutation.lock without holding any locks.ts lock (zero AB-BA deadlock).
        await mutationLockAsync(wdir, () => {}, { timeoutMs: Math.max(50, Math.ceil(waitRemaining)), signal });
      }
    }
  }

  // #917 RC-2 item 2: async inbox persist for event-loop owners (cluster-mesh
  // drain on central). Mirrors acquireMutationLocksForToolAsync ordering —
  // advisory inbox lock first, mutation lock non-blocking inside, retry after
  // an async kernel sleep — so no spawnSync flock or Atomics.wait ever runs.
  // The synchronous twin stays the CLI path, behaviour unchanged.
  async function putInboxMessageAsync(actor: string, envelope: H2AEnvelope): Promise<void> {
    assertWritable("putInboxMessageAsync");
    if (lockMode === "lease") {
      await withWriterMutationAsync(paths.root, "inbox", () => putInboxMessage(actor, envelope), { label: "inbox-put" });
      return;
    }
    const deadline = performance.now() + lockTimeoutMs;
    const lockPath = inboxLock(actor);
    if (!readOnly) ensureDir(dirname(lockPath));
    const observe = lockObserver();
    let lastRefusal: MutationLockUnavailableError | undefined;
    while (true) {
      const remaining = Math.max(1, Math.ceil(deadline - performance.now()));
      const attempt = await withLocksAsync(
        [lockPath],
        async () => {
          try {
            await withWriterMutationAsync(paths.root, "inbox", () => putInboxMessage(actor, envelope), { nonBlocking: true, label: "inbox-put" });
            return { ok: true as const };
          } catch (error) {
            if (error instanceof MutationLockUnavailableError || (error as { code?: string })?.code === "mutation_lock_unavailable") {
              return { ok: false as const, refusal: error as MutationLockUnavailableError };
            }
            throw error;
          }
        },
        observe ? { timeoutMs: remaining, observe } : { timeoutMs: remaining }
      );
      if (attempt.ok) return;
      lastRefusal = attempt.refusal;
      const waitRemaining = deadline - performance.now();
      if (waitRemaining <= 0) {
        throw lastRefusal ?? new MutationLockUnavailableError({ status: 1, signal: null, source: "request-budget" });
      }
      const wdir = writerDirectory(paths.root);
      if (existsSync(wdir)) {
        await mutationLockAsync(wdir, () => {}, { timeoutMs: Math.max(50, Math.ceil(waitRemaining)), label: "inbox-put" });
      } else {
        await new Promise((resolve) => setTimeout(resolve, Math.min(25, waitRemaining)));
      }
    }
  }

  // FIX-rroles: legacy registry rows exist on disk with `roles`/`scopes`
  // ABSENT (and, future-proof, possibly scalar). Normalize to arrays at the
  // read boundary so every consumer (`for..of` in org.ts
  // effectiveOrgInstances, `.includes`/`.filter`/`[0]` elsewhere) always sees
  // an iterable. Read-tolerant ONLY: rows on disk are never rewritten, and
  // `readJsonl` stays generic — it also serves types without roles/scopes.
  function toArray<T>(value: T[] | T | undefined | null): T[] {
    if (value === undefined || value === null) return [];
    return Array.isArray(value) ? value : [value];
  }

  // SERVES THE INSTANCE INDEX, NOT A FRESH PARSE. A production `instances.jsonl`
  // reaches tens of MB (44k rows), so re-reading it per call blocked the
  // central's main thread on every `h2a_send`/`h2a_inbox` and discovery. The
  // authoritative read stays in `readInstancesFile`; `getInstanceIndex` decides
  // when it is due again (file identity unchanged => no read at all). Rows are
  // cloned for the same reason `findInstance` clones: a caller must never be
  // able to edit the cache.
  function listInstances(): H2AActorRegistration[] {
    return (registrySnapshot ? getInstanceSnapshot() : getInstanceIndex()).all.map(cloneInstance);
  }

  // The authoritative parse, used only when the cache has to (re)build.
  function readInstancesFile(): H2AActorRegistration[] {
    // L0 registry-read measurement (detailed-gated so the hot path is untouched
    // when not tracing): the registry file size in bytes, recorded SEPARATELY
    // from any lock hold. This is the read the identity-resolution boot performs
    // against a large `instances.jsonl` — the candidate cause surface for T8.
    const trace = getActiveMcpTrace();
    if (trace?.detailed) {
      let bytes = 0;
      try {
        bytes = statSync(paths.instances).size;
      } catch {
        /* a missing/rotating registry is not a measurement failure */
      }
      return trace.span("registry_read", () => readInstancesRows(), { bytes });
    }
    return readInstancesRows();
  }

  function readInstancesRows(): H2AActorRegistration[] {
    return readRegistryRows<H2AActorRegistration>(paths.instances).map((reg) => ({
      ...reg,
      roles: toArray(reg.roles),
      scopes: toArray(reg.scopes)
    }));
  }

  // Derived append-only lookup cache for `instances.jsonl` when no on-disk
  // launch index exists. Validated by (dev, ino, size, mtimeNs, ctimeNs) plus
  // head/tail byte anchors; true appends read only the new byte tail, while
  // replacement, truncation, or in-place rewrites (including same-inode grows)
  // invalidate and rebuild from `readInstancesFile()`. Both `listInstances()`
  // and `findInstance()` are served from it: it is the single derivation of the
  // registry, so a full call never re-parses the file.
  const ANCHOR_BYTES = 128;
  type InstanceIndexCache = {
    dev: bigint;
    ino: bigint;
    size: bigint;
    mtimeNs: bigint;
    ctimeNs: bigint;
    headAnchor: Buffer;
    tailAnchor: Buffer;
    all: H2AActorRegistration[];
    byId: Map<string, H2AActorRegistration>;
  };
  let instanceIndex: InstanceIndexCache | undefined;
  let instanceSnapshot: Pick<InstanceIndexCache, "all" | "byId"> | undefined;

  function getInstanceSnapshot() {
    return instanceSnapshot ??= indexInstances(readInstancesRows());
  }

  function indexInstances(all: H2AActorRegistration[]) {
    const byId = new Map<string, H2AActorRegistration>();
    for (const entry of all) {
      if (!byId.has(entry.id)) byId.set(entry.id, entry);
    }
    return { all, byId };
  }

  function cloneInstance(reg: H2AActorRegistration): H2AActorRegistration {
    return {
      ...reg,
      roles: [...reg.roles],
      scopes: [...reg.scopes],
      capabilities: Array.isArray(reg.capabilities) ? [...reg.capabilities] : reg.capabilities,
      endpoints: Array.isArray(reg.endpoints)
        ? reg.endpoints.map((e) => (e && typeof e === "object" ? { ...e } : e))
        : reg.endpoints,
      publicKeys: Array.isArray(reg.publicKeys) ? [...reg.publicKeys] : reg.publicKeys,
      acceptedPolicies: Array.isArray(reg.acceptedPolicies)
        ? [...reg.acceptedPolicies]
        : reg.acceptedPolicies,
      ...(Array.isArray(reg.declaredCapabilities)
        ? { declaredCapabilities: [...reg.declaredCapabilities] }
        : {}),
      ...(reg.workspace && typeof reg.workspace === "object"
        ? { workspace: { ...reg.workspace } }
        : {})
    };
  }

  function normalizeInstance(reg: H2AActorRegistration): H2AActorRegistration {
    return { ...reg, roles: toArray(reg.roles), scopes: toArray(reg.scopes) };
  }

  function readExact(fd: number, offset: number, length: number): Buffer | undefined {
    if (length === 0) return Buffer.alloc(0);
    const buf = Buffer.allocUnsafe(length);
    let read = 0;
    while (read < length) {
      const n = readSync(fd, buf, read, length - read, offset + read);
      if (n === 0) return undefined;
      read += n;
    }
    return buf;
  }

  // The current view of `instances.jsonl`, valid for the file identity observed
  // right now. A cache miss costs one authoritative parse (plus anchors); a true
  // append costs one tail read; an unchanged file costs one `statSync`.
  function getInstanceIndex(): InstanceIndexCache {
    const st = statSync(paths.instances, { bigint: true, throwIfNoEntry: false });
    if (!st) {
      // An absent registry has no cached view: keeping the old rows would serve
      // ids that no longer exist AND hide a later re-created file whose size
      // never exceeds the dead cache's.
      instanceIndex = undefined;
      return { dev: 0n, ino: 0n, size: 0n, mtimeNs: 0n, ctimeNs: 0n,
        headAnchor: Buffer.alloc(0), tailAnchor: Buffer.alloc(0), all: [], byId: new Map() };
    }
    if (instanceIndex && instanceIndex.dev === st.dev && instanceIndex.ino === st.ino) {
      if (
        instanceIndex.size === st.size &&
        instanceIndex.mtimeNs === st.mtimeNs &&
        instanceIndex.ctimeNs === st.ctimeNs
      ) {
        return instanceIndex;
      }
      if (st.size > instanceIndex.size && instanceIndex.size > 0n) {
        let fd: number | undefined;
        try {
          fd = openSync(paths.instances, "r");
          const fdStat = fstatSync(fd, { bigint: true });
          if (
            fdStat.dev === instanceIndex.dev &&
            fdStat.ino === instanceIndex.ino &&
            fdStat.size > instanceIndex.size
          ) {
            const oldSize = Number(instanceIndex.size);
            const newSize = Number(fdStat.size);
            const delta = newSize - oldSize;
            const tailAnchorLen = instanceIndex.tailAnchor.length;
            const headAnchorLen = instanceIndex.headAnchor.length;
            if (Number.isSafeInteger(oldSize) && Number.isSafeInteger(newSize) && delta > 0) {
              const headCheck = readExact(fd, 0, headAnchorLen);
              const tailWithAnchor = readExact(fd, oldSize - tailAnchorLen, tailAnchorLen + delta);
              if (
                headCheck &&
                headCheck.equals(instanceIndex.headAnchor) &&
                tailWithAnchor &&
                tailWithAnchor.subarray(0, tailAnchorLen).equals(instanceIndex.tailAnchor) &&
                tailWithAnchor[tailWithAnchor.length - 1] === 10
              ) {
                const appended = tailWithAnchor.subarray(tailAnchorLen);
                const lines = appended.toString("utf8").split("\n");
                const added: H2AActorRegistration[] = [];
                for (const line of lines) {
                  if (line.length === 0) continue;
                  added.push(normalizeInstance(JSON.parse(line) as H2AActorRegistration));
                }
                for (const parsed of added) {
                  // `all` keeps every row, exactly like a full read; `byId` keeps
                  // the first registration of an id, which is what findInstance()
                  // resolved to before the cache existed.
                  if (!instanceIndex.byId.has(parsed.id)) instanceIndex.byId.set(parsed.id, parsed);
                  instanceIndex.all.push(parsed);
                }
                const nextTailLen = Math.min(ANCHOR_BYTES, newSize);
                instanceIndex.tailAnchor = Buffer.from(
                  tailWithAnchor.subarray(tailWithAnchor.length - nextTailLen)
                );
                if (nextTailLen > tailWithAnchor.length) {
                  const fullTail = readExact(fd, newSize - nextTailLen, nextTailLen);
                  if (fullTail) instanceIndex.tailAnchor = fullTail;
                }
                if (headAnchorLen < ANCHOR_BYTES) {
                  const fullHead = readExact(fd, 0, Math.min(ANCHOR_BYTES, newSize));
                  if (fullHead) instanceIndex.headAnchor = fullHead;
                }
                instanceIndex.size = fdStat.size;
                instanceIndex.mtimeNs = fdStat.mtimeNs;
                instanceIndex.ctimeNs = fdStat.ctimeNs;
                return instanceIndex;
              }
            }
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
        } finally {
          if (fd !== undefined) closeSync(fd);
        }
      }
    }
    const { all, byId } = indexInstances(readInstancesFile());
    if (Number.isSafeInteger(Number(st.size))) {
      const fileSize = Number(st.size);
      let fd: number | undefined;
      try {
        fd = openSync(paths.instances, "r");
        let headAnchor: Buffer | undefined;
        let tailAnchor: Buffer | undefined;
        if (fileSize === 0) {
          headAnchor = Buffer.alloc(0);
          tailAnchor = Buffer.alloc(0);
        } else {
          const len = Math.min(ANCHOR_BYTES, fileSize);
          headAnchor = readExact(fd, 0, len);
          tailAnchor = fileSize <= ANCHOR_BYTES ? headAnchor : readExact(fd, fileSize - len, len);
        }
        const after = fstatSync(fd, { bigint: true });
        if (
          after.dev === st.dev &&
          after.ino === st.ino &&
          after.size === st.size &&
          after.mtimeNs === st.mtimeNs &&
          after.ctimeNs === st.ctimeNs &&
          headAnchor &&
          tailAnchor &&
          (fileSize === 0 || tailAnchor[tailAnchor.length - 1] === 10)
        ) {
          instanceIndex = {
            dev: after.dev,
            ino: after.ino,
            size: after.size,
            mtimeNs: after.mtimeNs,
            ctimeNs: after.ctimeNs,
            headAnchor,
            tailAnchor,
            all,
            byId
          };
          return instanceIndex;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
    }
    // Uncached torn read (the file moved under us): consistent but not reusable.
    instanceIndex = undefined;
    return { dev: st.dev, ino: st.ino, size: st.size, mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs,
      headAnchor: Buffer.alloc(0), tailAnchor: Buffer.alloc(0), all, byId };
  }

  function findInstance(id: string): H2AActorRegistration | undefined {
    const indexed = registrySnapshot ? undefined : lookupLaunchRows<H2AActorRegistration>(paths.instances, "instances", launchLookupKey(id));
    if (indexed !== undefined) {
      const reg = indexed[0];
      return reg ? normalizeInstance(reg) : undefined;
    }
    const hit = (registrySnapshot ? getInstanceSnapshot() : getInstanceIndex()).byId.get(id);
    return hit ? cloneInstance(hit) : undefined;
  }

  function registerInstance(reg: H2AActorRegistration): void {
    assertWritable("registerInstance");
    // Warm/tail instanceIndex outside registryLock so the lock only performs an O(delta) check + append.
    if (findInstance(reg.id)) return;
    lock(
      registryLock,
      () => {
        if (findInstance(reg.id)) {
          return;
        }
        appendLaunchRow(paths.instances, "instances", reg);
      },
      lockOpts
    );
  }

  // Derived cache of keys.jsonl invalidated by (dev, ino, size, mtimeNs, ctimeNs).
  type KeyEventsCache = {
    stamp: string;
    all: H2AKeyEvent[];
    byInstance: Map<string, H2AKeyEvent[]>;
  };
  let keyEventsCache: KeyEventsCache | undefined;

  function getCachedKeyEvents(): KeyEventsCache {
    if (registrySnapshot) return keyEventsCache ??= readKeyEvents("");
    const stat = statSync(paths.keys, { bigint: true, throwIfNoEntry: false });
    if (!stat) {
      if (!keyEventsCache || keyEventsCache.stamp !== "") {
        keyEventsCache = { stamp: "", all: [], byInstance: new Map() };
      }
      return keyEventsCache;
    }
    const stamp = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    if (keyEventsCache && keyEventsCache.stamp === stamp) return keyEventsCache;
    return keyEventsCache = readKeyEvents(stamp);
  }

  function readKeyEvents(stamp: string): KeyEventsCache {
    const all = readRegistryRows<H2AKeyEvent>(paths.keys);
    const byInstance = new Map<string, H2AKeyEvent[]>();
    for (const e of all) {
      let arr = byInstance.get(e.instance);
      if (!arr) { arr = []; byInstance.set(e.instance, arr); }
      arr.push(e);
    }
    return { stamp, all, byInstance };
  }

  // DEC-078: the active public keys for an instance = the keys baked into its
  // registration PLUS keys added to the keyring, MINUS any revoked. Derived
  // from append-only sources so a rotation never rewrites a registration.
  function listInstanceKeys(instanceId: string): string[] {
    const fromRegistration = findInstance(instanceId)?.publicKeys ?? [];
    const indexed = registrySnapshot ? undefined : lookupLaunchRows<H2AKeyEvent>(paths.keys, "keys", launchLookupKey(instanceId));
    const events = indexed
      ? indexed.filter((e) => e.instance === instanceId)
      : (getCachedKeyEvents().byInstance.get(instanceId) ?? []);
    const revoked = new Set(
      events.filter((e) => e.type === "revoked").map((e) => e.publicKey)
    );
    const active = new Set<string>();
    for (const pem of fromRegistration) active.add(pem);
    for (const e of events) {
      if (e.type === "added") active.add(e.publicKey);
    }
    for (const pem of revoked) active.delete(pem);
    return [...active];
  }

  // DEC-087: raw keyring events (added/revoked, append-only) for posture
  // derivation — `auditNhiPosture` reads these to age active keys (NHI7).
  function listKeyEvents(): H2AKeyEvent[] {
    return getCachedKeyEvents().all.slice();
  }

  function addInstanceKey(instanceId: string, publicKeyPem: string): void {
    assertWritable("addInstanceKey");
    lock(
      registryLock,
      () => {
        if (!findInstance(instanceId)) {
          throw new Error(`Instance not registered: ${instanceId}`);
        }
        if (listInstanceKeys(instanceId).includes(publicKeyPem)) {
          throw new Error(`Key already registered for ${instanceId}`);
        }
        appendLaunchRow(paths.keys, "keys", {
          instance: instanceId,
          publicKey: publicKeyPem,
          type: "added",
          at: new Date().toISOString()
        });
      },
      lockOpts
    );
  }

  // DEC-079: revoke a key (rotate-out). Appends a `revoked` event; the
  // `listInstanceKeys` union already subtracts it, so the verifier stops
  // accepting it. Rejects revoking a key that is not currently active.
  function revokeInstanceKey(instanceId: string, publicKeyPem: string): void {
    lock(
      registryLock,
      () => {
        if (!listInstanceKeys(instanceId).includes(publicKeyPem)) {
          throw new Error(`Key not active for ${instanceId}`);
        }
        appendLaunchRow(paths.keys, "keys", {
          instance: instanceId,
          publicKey: publicKeyPem,
          type: "revoked",
          at: new Date().toISOString()
        });
      },
      lockOpts
    );
  }

  // DEC-109: append-only org-membership grants, layered over registrations like
  // the DEC-078 keyring. A grant only augments an already-registered instance
  // (keyed-only); the `effectiveOrgInstances` union surfaces it to diff/discover.
  function listOrgMembership(): H2AOrgMembershipGrant[] {
    return readJsonl<H2AOrgMembershipGrant>(paths.orgMembership);
  }

  function grantOrgMembership(grant: H2AOrgMembershipGrant): void {
    lock(
      registryLock,
      () => {
        if (!listInstances().some((r) => r.instance === grant.instance)) {
          throw new Error(`Instance not registered: ${grant.instance}`);
        }
        appendJsonl(paths.orgMembership, grant);
      },
      lockOpts
    );
  }

  function listSubagents(): H2ASubagentBinding[] {
    return readJsonl<H2ASubagentBinding>(paths.subagents);
  }

  function findSubagent(id: string): H2ASubagentBinding | undefined {
    return listSubagents().find((entry) => entry.id === id);
  }

  function listSubagentsOf(parentInstance: string): H2ASubagentBinding[] {
    return listSubagents().filter((b) => b.parentInstance === parentInstance);
  }

  // DEC-071: append-only per-subagent audit log. Callers append under the
  // registry lock (low-volume, co-located with the binding registry).
  function appendSubagentAudit(event: H2ASubagentAuditEvent): void {
    appendJsonl(paths.subagentAudit, event);
  }

  function readSubagentAudit(subagentId: string): H2ASubagentAuditEvent[] {
    return readJsonl<H2ASubagentAuditEvent>(paths.subagentAudit).filter(
      (e) => e.subagent === subagentId
    );
  }

  function readSubagentAuditOf(parentInstance: string): H2ASubagentAuditEvent[] {
    const ids = new Set(listSubagentsOf(parentInstance).map((b) => b.id));
    return readJsonl<H2ASubagentAuditEvent>(paths.subagentAudit).filter((e) =>
      ids.has(e.subagent)
    );
  }

  // DEC-072: a subagent's lifecycle status is *derived* from the append-only
  // audit log rather than stored mutably — a `revoked` event flips it. This
  // keeps `subagents.jsonl` append-only (no in-place binding edit) and reuses
  // the slice-4 audit as the single source of truth.
  function subagentStatus(subagentId: string): H2ASubagentStatus {
    const events = readSubagentAudit(subagentId);
    return events.some((e) => e.type === "revoked") ? "revoked" : "active";
  }

  // DEC-072: takeover at subagent granularity. Revoking deactivates a subagent
  // (future routing is refused); its pending inbox stays readable by the parent
  // via the fan-in (DEC-070), which is how the parent reclaims its work.
  function revokeSubagent(subagentId: string, reason?: string): void {
    lock(
      registryLock,
      () => {
        if (!findSubagent(subagentId)) {
          throw new Error(`Subagent not registered: ${subagentId}`);
        }
        if (subagentStatus(subagentId) === "revoked") {
          throw new Error(`Subagent already revoked: ${subagentId}`);
        }
        appendSubagentAudit({
          subagent: subagentId,
          type: "revoked",
          at: new Date().toISOString(),
          ...(reason ? { reason } : {})
        });
      },
      lockOpts
    );
  }

  // DEC-089: coordinated NHI offboarding. Revokes every active key and every
  // active subagent of the instance (each via the already-locked revoke
  // primitives — no nested lock), then appends a tombstone. Re-running is safe:
  // it revokes only what is still active, so a second call records 0/empty.
  function offboardInstance(instanceId: string, reason?: string): H2AOffboardTombstone {
    if (!findInstance(instanceId)) {
      throw new Error(`Instance not registered: ${instanceId}`);
    }
    const activeKeys = listInstanceKeys(instanceId);
    for (const pem of activeKeys) revokeInstanceKey(instanceId, pem);
    const activeSubs = listSubagentsOf(instanceId).filter(
      (b) => subagentStatus(b.id) === "active"
    );
    for (const b of activeSubs) revokeSubagent(b.id, reason ?? "offboard");
    const tombstone: H2AOffboardTombstone = {
      instance: instanceId,
      ...(reason ? { reason } : {}),
      revokedKeys: activeKeys.length,
      revokedSubagents: activeSubs.map((b) => b.id),
      at: new Date().toISOString()
    };
    lock(registryLock, () => appendJsonl(paths.offboard, tombstone), lockOpts);
    return tombstone;
  }

  function listOffboards(): H2AOffboardTombstone[] {
    return readJsonl<H2AOffboardTombstone>(paths.offboard);
  }

  // DEC-068: subagent bindings share the registry lock with instance
  // registration — both are low-volume registry appends, so one lock keeps the
  // two files mutually consistent (a binding's parent must already be present).
  function registerSubagent(binding: H2ASubagentBinding): void {
    lock(
      registryLock,
      () => {
        const parent = findInstance(binding.parentInstance);
        if (!parent) {
          throw new Error(
            `Subagent parent not registered: ${binding.parentInstance}`
          );
        }
        const validation = validateSubagentBinding(binding, parent);
        if (!validation.ok) {
          throw new Error(
            `Invalid subagent binding (${binding.id}): ${validation.errors.join(", ")}`
          );
        }
        if (findSubagent(binding.id)) {
          throw new Error(`Subagent already registered: ${binding.id}`);
        }
        appendJsonl(paths.subagents, binding);
        appendSubagentAudit({
          subagent: binding.id,
          type: "registered",
          at: new Date().toISOString()
        });
      },
      lockOpts
    );
  }

  function negotiationStateFile(id: string): string {
    return `${negotiationDir(paths, id)}/state.json`;
  }

  function openNegotiation(record: H2ANegotiationRecord): H2ANegotiationRecord {
    assertValidNegotiationState(record.status);
    ensureDir(negotiationDir(paths, record.id));
    return lock(
      negotiationLock(record.id),
      () => {
        const file = negotiationStateFile(record.id);
        if (existsSync(file)) {
          throw new Error(`Negotiation already open: ${record.id}`);
        }
        writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`, "utf8");
        return record;
      },
      lockOpts
    );
  }

  function readNegotiation(id: string): H2ANegotiationRecord | undefined {
    const file = negotiationStateFile(id);
    if (!existsSync(file)) return undefined;
    return JSON.parse(readFileSync(file, "utf8")) as H2ANegotiationRecord;
  }

  function updateNegotiationStatus(
    id: string,
    status: H2ANegotiationRecord["status"]
  ): H2ANegotiationRecord {
    assertValidNegotiationState(status);
    ensureDir(negotiationDir(paths, id));
    return lock(
      negotiationLock(id),
      () => {
        const current = readNegotiation(id);
        if (!current) {
          throw new Error(`Negotiation not found: ${id}`);
        }
        const updated: H2ANegotiationRecord = { ...current, status };
        writeFileSync(
          negotiationStateFile(id),
          `${JSON.stringify(updated, null, 2)}\n`,
          "utf8"
        );
        return updated;
      },
      lockOpts
    );
  }

  function readNegotiationJournalUnlocked(
    negotiationId: string
  ): H2AJournalEntry<unknown>[] {
    const file = negotiationJournalFile(paths, negotiationId);
    if (!existsSync(file)) return [];
    const entries = readJsonl<H2AJournalEntry<unknown>>(file);
    const check = verifyJournalChain(entries);
    if (!check.ok) {
      throw new Error(
        `Negotiation ${negotiationId}: corrupt journal chain at index ${check.index}: ${check.reason}`
      );
    }
    return entries;
  }

  function readNegotiationJournal(
    negotiationId: string
  ): H2AJournalEntry<unknown>[] {
    return readNegotiationJournalUnlocked(negotiationId);
  }

  // NOTIFY-TAIL-01 (#1011): stamp-cached verified journal tail (count + last
  // entry only) for notification ticks. An unchanged stamp serves the verified
  // tail without reading the journal; any changed stamp fully re-verifies the
  // whole chain, because growth alone does not prove append-only integrity.
  type JournalTailCache = {
    dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint;
    count: number;
    last?: H2AJournalEntry<unknown>;
  };
  const JOURNAL_TAIL_CACHE_MAX = 256;
  const journalTailCache = new Map<string, JournalTailCache>();
  function journalTailResult(cache: JournalTailCache): H2ANegotiationJournalTail {
    const last = cache.last ? structuredClone(cache.last) : undefined;
    return { count: cache.count, last };
  }
  function cacheJournalTail(id: string, cache: JournalTailCache): void {
    if (!journalTailCache.has(id) && journalTailCache.size >= JOURNAL_TAIL_CACHE_MAX) {
      const oldest = journalTailCache.keys().next().value;
      if (oldest !== undefined) journalTailCache.delete(oldest);
    }
    journalTailCache.set(id, cache);
  }
  type JournalStamp = Pick<JournalTailCache, "dev" | "ino" | "size" | "mtimeNs" | "ctimeNs">;
  function sameJournalStamp(a: JournalStamp, b: JournalStamp): boolean {
    return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
  }
  function rebuildJournalTail(id: string, file: string, before: JournalStamp): H2ANegotiationJournalTail {
    // Build a separate candidate: the live cache entry is neither deleted nor
    // mutated until the full read, the whole-chain verification inside it and
    // the post-read stamp check have all completed. A failed read therefore
    // leaves the previous verified entry untouched, and a candidate whose
    // stamp moved under the read is returned uncached, never published.
    const entries = readNegotiationJournalUnlocked(id);
    const last = entries[entries.length - 1];
    const result: H2ANegotiationJournalTail = { count: entries.length, last: undefined };
    if (last) result.last = structuredClone(last);
    const after = statSync(file, { bigint: true, throwIfNoEntry: false });
    if (!after) {
      journalTailCache.delete(id);
      return result;
    }
    if (!sameJournalStamp(before, after)) return result;
    cacheJournalTail(id, {
      dev: after.dev, ino: after.ino, size: after.size, mtimeNs: after.mtimeNs, ctimeNs: after.ctimeNs,
      count: entries.length, last
    });
    return result;
  }
  function readNegotiationJournalTail(negotiationId: string): H2ANegotiationJournalTail {
    const file = negotiationJournalFile(paths, negotiationId);
    const st = statSync(file, { bigint: true, throwIfNoEntry: false });
    if (!st) {
      journalTailCache.delete(negotiationId);
      return { count: 0, last: undefined };
    }
    const cached = journalTailCache.get(negotiationId);
    if (cached && sameJournalStamp(cached, st)) return journalTailResult(cached);
    return rebuildJournalTail(negotiationId, file, st);
  }

  function appendNegotiationEvent<TBody>(
    negotiationId: string,
    payload: H2AJournalPayload<TBody>
  ): H2AJournalEntry<TBody> {
    if (isConsentId(negotiationId)) throw new Error("Reserved drive-consent namespace");
    ensureDir(negotiationDir(paths, negotiationId));
    return lock(
      negotiationLock(negotiationId),
      () => {
        const file = negotiationJournalFile(paths, negotiationId);
        const existing = readNegotiationJournalUnlocked(negotiationId);
        const previous = existing[existing.length - 1];
        const entry = previous
          ? appendJournalEntry(previous, payload)
          : createJournalEntry(payload);
        appendJsonl(file, entry);
        return entry;
      },
      lockOpts
    );
  }


  function readDriveConsentChain(from: string, to: string): H2AJournalEntry<unknown>[] {
    return readNegotiationJournalUnlocked(consentPairId(from, to));
  }

  // Derived domain index only: never a source of authority or a verified-head
  // shortcut. External changes rebuild from the entire journal. Full historical
  // verification also runs periodically, and by default at startup, outside registryLock.
  const consentWindow = 48 * 60 * 60 * 1000;
  const CONSENT_ASYNC_SLICE_ENTRIES = 250;
  type ConsentIndex = {
    stamp: string; entries: H2AJournalEntry<unknown>[];
    last?: H2AJournalEntry<unknown>; high: number;
    admissions: Map<string, number>;
  };
  const consentFailures = new Map<string, unknown>();
  const consentFailureStamps = new Map<string, string>();
  let verifyingHistory = false;
  // The live store retains the timer target through its consent index.
  const consentMaintenance = {
    indexes: new Map<string, ConsentIndex>(),
    verifyAsync: verifyConsentHistoryAsync
  };
  function consentStamp(id: string): string {
    const file = negotiationJournalFile(paths, id);
    const s = statSync(file, { bigint: true, throwIfNoEntry: false });
    if (!s) return "";
    return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":");
  }
  function consentStampAsync(id: string): Promise<string> {
    return fileStampAsync(negotiationJournalFile(paths, id));
  }
  async function fileStampAsync(file: string): Promise<string> {
    try {
      const s = await fsPromises.stat(file, { bigint: true });
      return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
      throw error;
    }
  }
  function indexConsentEntry(index: ConsentIndex, entry: H2AJournalEntry<unknown>): void {
    index.last = entry;
    const body = entry.body as {kind?:string;observedAt?:number;admissionId?:string};
    if (body?.kind === 'drive-consent.audit') {
      if (typeof body.observedAt === 'number') {
        index.high = Math.max(index.high,body.observedAt);
        if (body.admissionId) index.admissions.set(body.admissionId,body.observedAt);
      }
    } else index.entries.push(entry);
  }
  function pruneConsentIndex(index: ConsentIndex, now: number): void {
    const regCache = new Map<string, ReturnType<typeof findInstance>>();
    const reg = (id: string) => {
      if (!regCache.has(id)) regCache.set(id, findInstance(id));
      return regCache.get(id);
    };
    const keysCache = new Map<string, string[]>();
    const memoListInstanceKeys = (id: string) => {
      let cached = keysCache.get(id);
      if (!cached) { cached = listInstanceKeys(id); keysCache.set(id, cached); }
      return cached;
    };
    let cachedKeyEvents: H2AKeyEvent[] | undefined;
    const memoListKeyEvents = () => (cachedKeyEvents ??= listKeyEvents());
    // Compute liveness before applying receipt age: a negative may have been
    // received long before the live request it overrides in an existing journal.
    const live = new Set<unknown>();
    const known = new Set<unknown>();
    // Retain decisive evidence and its request: O(negatives + conflicts), not
    // O(history). projectConsent still verifies it; no verdict is cached.
    const terminalHashes = new Set<unknown>();
    const decisiveGrantHashes = new Set<unknown>();
    const grantHashes = new Map<unknown, string>();
    for (const entry of index.entries) {
      if (!evidence(entry.body)) continue;
      const p = entry.body.payload;
      if (p.kind === 'h2a.drive.consent.revocation' || p.kind === 'h2a.drive.consent.refusal') {
        terminalHashes.add(p.requestHash);
      } else if (p.kind === 'h2a.drive.consent.grant') {
        const hash = computeHash(p), previous = grantHashes.get(p.requestHash);
        if (previous !== undefined && previous !== hash ||
          p.principal === undefined && typeof p.to === 'string' && reg(p.to)?.principal !== undefined) {
          decisiveGrantHashes.add(p.requestHash);
        }
        grantHashes.set(p.requestHash,hash);
      }
    }
    let lastExpired: {id: unknown; end: number} | undefined;
    for (const entry of index.entries) {
      if (!evidence(entry.body) || entry.body.payload.kind !== 'h2a.drive.consent.request') continue;
      const p = entry.body.payload;
      known.add(p.requestId);
      const end = Date.parse(String(p.requestedNotAfter));
      if (!Number.isFinite(end) || end > now) live.add(p.requestId);
      else if ((!lastExpired || end > lastExpired.end) &&
        typeof p.from === 'string' && typeof p.to === 'string' &&
        projectConsent({findInstance:reg,listInstanceKeys:memoListInstanceKeys,listKeyEvents:memoListKeyEvents},p.from,p.to,[entry],now).requests > 0) {
        lastExpired = {id:p.requestId,end};
      }
    }
    // Keep one request witness even beyond receipt age: pair revocation is
    // considered by the source of truth only when a valid request exists.
    if (lastExpired) live.add(lastExpired.id);
    index.entries = index.entries.filter(entry => {
      if (!evidence(entry.body)) return Date.parse(entry.createdAt) >= now-consentWindow;
      const p = entry.body.payload;
      if (p.kind === 'h2a.drive.consent.request') {
        const hash = computeHash(p);
        if (terminalHashes.has(hash) || decisiveGrantHashes.has(hash)) return true;
      }
      if (known.has(p.requestId) && (p.kind === 'h2a.drive.consent.refusal' ||
        p.kind === 'h2a.drive.consent.grant' && decisiveGrantHashes.has(p.requestHash))) return true;
      if (p.kind === 'h2a.drive.consent.revocation') {
        // pair:true can ALSO be request-related in historical journals; that
        // terminal meaning survives its pair window, exactly as in projection.
        return known.has(p.requestId) || p.pair === true && instant(p.notAfter) > now;
      }
      if (known.has(p.requestId)) return live.has(p.requestId);
      return Date.parse(entry.createdAt) >= now-consentWindow;
    });
    for (const [id,at] of index.admissions) {
      if (at >= now-consentWindow) break;
      index.admissions.delete(id);
    }
  }
  // A journal slice can contain a single expired request that needs the entire
  // registry. Build the two lookups lazily, once per maintenance pass. Never
  // use these snapshots for live authorization or publish a torn projection.
  function consentRegistry(maxSliceMs: number) {
    const stamps = new Map<string, string>();
    let actors: Map<string, H2AActorRegistration> | undefined;
    let events: Map<string, H2AKeyEvent[]> | undefined;

    async function scan<T>(file: string, accept: (row: T) => void): Promise<void> {
      const stamp = await fileStampAsync(file);
      stamps.set(file, stamp);
      if (!stamp) return;
      const stream = createReadStream(file, { encoding: "utf8", highWaterMark: 64 * 1024 });
      let tail = "", start = performance.now(), count = 0;
      for await (const chunk of stream) {
        const lines = (tail + chunk).split("\n");
        tail = lines.pop()!;
        for (const line of lines) {
          if (line) accept(JSON.parse(line));
          if (++count >= CONSENT_ASYNC_SLICE_ENTRIES || performance.now() - start >= maxSliceMs) {
            await new Promise<void>(resolve => setImmediate(resolve));
            start = performance.now();
            count = 0;
          }
        }
      }
      if (tail) accept(JSON.parse(tail));
    }

    async function registrations() {
      if (!actors) {
        const rows = new Map<string, H2AActorRegistration>();
        await scan<H2AActorRegistration>(paths.instances, row => {
          if (!rows.has(row.id)) rows.set(row.id, normalizeInstance(row));
        });
        actors = rows;
      }
      return actors;
    }

    async function validRequest(sender: string, to: string, entry: H2AJournalEntry<unknown>, now: number) {
      const rows = await registrations();
      if (!events) {
        const byInstance = new Map<string, H2AKeyEvent[]>();
        await scan<H2AKeyEvent>(paths.keys, event => {
          const history = byInstance.get(event.instance);
          if (history) history.push(event);
          else byInstance.set(event.instance, [event]);
        });
        events = byInstance;
      }
      // A single request is valid if any historical key verifies it. Limit
      // signature checks per turn even for a sender with many key rotations.
      const history = events.get(sender) ?? [];
      const batchSize = 32;
      for (let i = 0; i === 0 || i < history.length; i += batchSize) {
        if (i) await new Promise<void>(resolve => setImmediate(resolve));
        const result = projectConsent({
          findInstance: id => rows.get(id),
          listKeyEvents: () => history.slice(i, i + batchSize),
          listInstanceKeys: () => { throw Error("unexpected live key lookup during historical verification"); }
        }, sender, to, [entry], now);
        if (result.requests > 0) return true;
      }
      return false;
    }

    async function unchanged() {
      for (const [file, stamp] of stamps) {
        if (stamp !== await fileStampAsync(file)) {
          stamps.clear();
          actors = events = undefined;
          return false;
        }
      }
      return true;
    }
    return { registrations, validRequest, unchanged };
  }

  type ConsentRegistry = ReturnType<typeof consentRegistry>;
  async function pruneConsentIndexAsync(index: ConsentIndex, now: number, registry: ConsentRegistry, maxSliceMs: number): Promise<void> {
    const live = new Set<unknown>();
    const known = new Set<unknown>();
    const terminalHashes = new Set<unknown>();
    const decisiveGrantHashes = new Set<unknown>();
    const grantHashes = new Map<unknown, string>();
    let sliceStart = performance.now();
    let opsInSlice = 0;
    const maybeYield = async () => {
      opsInSlice++;
      if (opsInSlice >= CONSENT_ASYNC_SLICE_ENTRIES || performance.now() - sliceStart >= maxSliceMs) {
        await new Promise<void>(r => setImmediate(r));
        sliceStart = performance.now();
        opsInSlice = 0;
      }
    };

    for (const entry of index.entries) {
      await maybeYield();
      if (!evidence(entry.body)) continue;
      const p = entry.body.payload;
      if (p.kind === 'h2a.drive.consent.revocation' || p.kind === 'h2a.drive.consent.refusal') {
        terminalHashes.add(p.requestHash);
      } else if (p.kind === 'h2a.drive.consent.grant') {
        const hash = computeHash(p), previous = grantHashes.get(p.requestHash);
        if (previous !== undefined && previous !== hash ||
          p.principal === undefined && typeof p.to === 'string' && (await registry.registrations()).get(p.to)?.principal !== undefined) {
          decisiveGrantHashes.add(p.requestHash);
        }
        grantHashes.set(p.requestHash, hash);
      }
    }

    let lastExpired: {id: unknown; end: number} | undefined;
    for (const entry of index.entries) {
      await maybeYield();
      if (!evidence(entry.body) || entry.body.payload.kind !== 'h2a.drive.consent.request') continue;
      const p = entry.body.payload;
      known.add(p.requestId);
      const end = Date.parse(String(p.requestedNotAfter));
      if (!Number.isFinite(end) || end > now) live.add(p.requestId);
      else if ((!lastExpired || end > lastExpired.end) &&
        typeof p.from === 'string' && typeof p.to === 'string' &&
        await registry.validRequest(p.from, p.to, entry, now)) {
        lastExpired = {id:p.requestId,end};
      }
    }

    if (lastExpired) live.add(lastExpired.id);
    const kept: H2AJournalEntry<unknown>[] = [];
    for (const entry of index.entries) {
      await maybeYield();
      let keep: boolean;
      if (!evidence(entry.body)) keep = Date.parse(entry.createdAt) >= now - consentWindow;
      else {
        const p = entry.body.payload;
        if (p.kind === 'h2a.drive.consent.request') {
          const hash = computeHash(p);
          keep = terminalHashes.has(hash) || decisiveGrantHashes.has(hash) || (known.has(p.requestId) ? live.has(p.requestId) : Date.parse(entry.createdAt) >= now - consentWindow);
        } else if (known.has(p.requestId) && (p.kind === 'h2a.drive.consent.refusal' ||
          p.kind === 'h2a.drive.consent.grant' && decisiveGrantHashes.has(p.requestHash))) {
          keep = true;
        } else if (p.kind === 'h2a.drive.consent.revocation') {
          keep = known.has(p.requestId) || p.pair === true && instant(p.notAfter) > now;
        } else if (known.has(p.requestId)) {
          keep = live.has(p.requestId);
        } else {
          keep = Date.parse(entry.createdAt) >= now - consentWindow;
        }
      }
      if (keep) kept.push(entry);
    }
    index.entries = kept;
    for (const [id, at] of index.admissions) {
      if (at >= now - consentWindow) break;
      index.admissions.delete(id);
    }
  }
  const sharedConsentKey = (id: string): string => `${paths.root}\0${id}`;
  function cachedConsentIndex(id: string, currentStamp: string): ConsentIndex | undefined {
    const local = consentMaintenance.indexes.get(id);
    if (local && local.stamp === currentStamp) return local;
    const shared = sharedConsentCache.get(sharedConsentKey(id));
    if (!shared || shared.stamp !== currentStamp) return undefined;
    const copy: ConsentIndex = {
      stamp: shared.stamp, entries: [...shared.entries], last: shared.last,
      high: shared.high, admissions: new Map(shared.admissions)
    };
    consentMaintenance.indexes.set(id, copy);
    return copy;
  }
  function rebuildConsentIndex(id: string): ConsentIndex {
    const stamp = consentStamp(id);
    const entries = readNegotiationJournalUnlocked(id);
    if (stamp !== consentStamp(id)) throw Error('consent-unavailable: journal changed during rebuild');
    const index: ConsentIndex = {stamp,entries:[],high:0,admissions:new Map()};
    for (const entry of entries) indexConsentEntry(index,entry);
    pruneConsentIndex(index,index.high);
    consentMaintenance.indexes.set(id,index);
    cacheConsentIndex(sharedConsentKey(id), index);
    consentFailures.delete(id);
    consentFailureStamps.delete(id);
    return index;
  }
  async function rebuildConsentIndexAsync(id: string, registry: ConsentRegistry, maxSliceMs: number): Promise<void> {
    const file = negotiationJournalFile(paths, id);
    for (let attempt = 0; attempt < 3; attempt++) {
      const startStamp = await consentStampAsync(id);
      if (startStamp === "") {
        consentMaintenance.indexes.set(id, { stamp: "", entries: [], high: 0, admissions: new Map() });
        consentFailures.delete(id);
        consentFailureStamps.delete(id);
        return;
      }
      const index: ConsentIndex = { stamp: startStamp, entries: [], high: 0, admissions: new Map() };
      const stream = createReadStream(file, { encoding: "utf8", highWaterMark: 64 * 1024 });
      const rl = createInterface({ input: stream, crlfDelay: Infinity });
      let lineIndex = 0;
      let prevSequence: number | undefined;
      let prevContentHash: string | undefined;
      let sliceStart = performance.now();
      let linesInSlice = 0;
      try {
        for await (const line of rl) {
          if (line.length === 0) continue;
          const entry = JSON.parse(line) as H2AJournalEntry<unknown>;
          const check = verifyJournalEntryStep(entry, lineIndex, prevSequence, prevContentHash);
          if (!check.ok) {
            throw new Error(
              `Negotiation ${id}: corrupt journal chain at index ${check.index}: ${check.reason}`
            );
          }
          prevSequence = entry.sequence;
          prevContentHash = entry.contentHash;
          lineIndex++;
          indexConsentEntry(index, entry);
          linesInSlice++;
          if (linesInSlice >= CONSENT_ASYNC_SLICE_ENTRIES || performance.now() - sliceStart >= maxSliceMs) {
            await new Promise<void>(r => setImmediate(r));
            sliceStart = performance.now();
            linesInSlice = 0;
          }
        }
      } finally {
        rl.close();
        stream.destroy();
      }
      try {
        await pruneConsentIndexAsync(index, index.high, registry, maxSliceMs);
      } catch (error) {
        if (!await registry.unchanged()) continue;
        throw error;
      }
      if (!await registry.unchanged()) continue;
      const endStamp = await consentStampAsync(id);
      if (endStamp !== startStamp) {
        // Concurrent write during a setImmediate yield: retry up to 2 times, then abandon cleanly without polluting consentFailures.
        continue;
      }
      consentMaintenance.indexes.set(id, index);
      cacheConsentIndex(sharedConsentKey(id), index);
      consentFailures.delete(id);
      consentFailureStamps.delete(id);
      return;
    }
  }
  function consentIndex(id: string, now: number): ConsentIndex {
    const currentStamp = consentStamp(id);
    if (consentFailures.has(id) && consentFailureStamps.get(id) === currentStamp) {
      throw consentFailures.get(id);
    }
    let index = cachedConsentIndex(id, currentStamp);
    if (!index) index = rebuildConsentIndex(id);
    if (consentFailures.has(id)) throw consentFailures.get(id);
    if (!Number.isFinite(now) || now < index.high) throw Error('consent-unavailable: receiver clock rollback');
    pruneConsentIndex(index,index.high);
    return index;
  }
  const consentTelemetry = options.consentTelemetry ?? (diagnosticIsTTY(process.stderr) ? () => undefined : (line: string) => console.error(line));
  function emitConsentBudgetTelemetry(markerPath: string, started: number): void {
    const durationMs = performance.now() - started;
    // Reserve 90% of identity acquisition for all other startup work.
    const budgetFraction = 0.1;
    const thresholdMs = MCP_IDENTITY_TIMEOUT_MS * budgetFraction;
    const alertThresholdMs = MCP_IDENTITY_TIMEOUT_MS * 0.05;
    const due = durationMs >= thresholdMs;
    const track = '01M39VC11XBNSE8W2ASMQRRKZV';
    // Emit independently of marker persistence, including on EACCES/EROFS roots.
    if (options.alwaysEmitConsentBudget || durationMs >= alertThresholdMs) {
      consentTelemetry(JSON.stringify({event:'drive-consent.full-verification',durationMs,
        alertThresholdMs,thresholdMs,budgetFraction,identityDeadlineMs:MCP_IDENTITY_TIMEOUT_MS,
        due,track,action:due ? 'ESCALATE debt -> due' : 'observe'}));
    }
    try {
      if (due) writeFileSync(markerPath,JSON.stringify({durationMs,thresholdMs,
        identityDeadlineMs:MCP_IDENTITY_TIMEOUT_MS,crossedAt:new Date().toISOString(),track})+'\n');
      else unlinkSync(markerPath);
    } catch { /* Best effort only: marker failures never block store creation. */ }
  }
  function replayConsentBudgetMarker(markerPath: string): void {
    // Replay before rechecking: even a recovered store reports its outstanding crossing.
    try {
      const marker = JSON.parse(readFileSync(markerPath,'utf8'));
      consentTelemetry(JSON.stringify({...marker,event:'drive-consent.full-verification',
        due:true,replayed:true,action:'ESCALATE debt -> due'}));
    } catch { /* Observability must never make a read-only store unavailable. */ }
  }
  function verifyConsentHistory(): void {
    const markerPath = join(paths.root,'drive-consent-budget.json');
    replayConsentBudgetMarker(markerPath);
    const started = performance.now();
    try {
      if (!existsSync(paths.negotiations)) return;
      for (const dir of readdirSync(paths.negotiations)) {
        if (!dir.startsWith('drive-consent__')) continue;
        // Pair IDs contain the sha256: prefix too; both colons are escaped
        // by safePathSegment. Hashes themselves contain no underscores.
        const id = dir.replaceAll('__',':');
        const currentStamp = consentStamp(id);
        if (cachedConsentIndex(id, currentStamp) && !consentFailures.has(id)) continue;
        try { rebuildConsentIndex(id); } catch (error) { consentFailures.set(id,error); consentFailureStamps.set(id,currentStamp); }
      }
    } finally {
      emitConsentBudgetTelemetry(markerPath, started);
    }
  }
  async function verifyConsentHistoryAsync(maxSliceMs = 8): Promise<void> {
    if (verifyingHistory) return;
    verifyingHistory = true;
    const markerPath = join(paths.root,'drive-consent-budget.json');
    replayConsentBudgetMarker(markerPath);
    const started = performance.now();
    try {
      let dirs: string[];
      try {
        dirs = await fsPromises.readdir(paths.negotiations);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        consentTelemetry(JSON.stringify({
          event: "drive-consent.verification-error",
          stage: "readdir",
          code: (error as NodeJS.ErrnoException).code ?? null,
          message: error instanceof Error ? error.message : String(error)
        }));
        return;
      }
      const registry = consentRegistry(maxSliceMs);
      let sliceStart = performance.now();
      for (const dir of dirs) {
        if (!dir.startsWith('drive-consent__')) continue;
        const id = dir.replaceAll('__',':');
        let currentStamp: string | undefined;
        try {
          currentStamp = await consentStampAsync(id);
          if (cachedConsentIndex(id, currentStamp) && !consentFailures.has(id)) continue;
          await rebuildConsentIndexAsync(id, registry, maxSliceMs);
        } catch (error) {
          consentFailures.set(id, error);
          consentFailureStamps.set(id, currentStamp ?? "__stat_error__");
        }
        if (performance.now() - sliceStart >= maxSliceMs) {
          await new Promise<void>(r => setImmediate(r));
          sliceStart = performance.now();
        }
      }
    } finally {
      verifyingHistory = false;
      emitConsentBudgetTelemetry(markerPath, started);
    }
  }
  if (!options.disableConsentHistoryMaintenance) {
    if (!options.deferConsentHistoryVerification) verifyConsentHistory();
    scheduleConsentMaintenance(new WeakRef(consentMaintenance), consentTelemetry);
  }

  // Scan/rebuild before taking registryLock, then check the file stamp under
  // the original registry -> pair lock order. Never scan under registryLock.
  function consentTransaction<T>(from: string, to: string, fn: (entries: H2AJournalEntry<unknown>[], append: (body: unknown, type?: H2AJournalPayload['type']) => void, now: number, index: ConsentIndex) => T, clock?: number): T {
    assertWritable('drive-consent');
    if (lockMode !== 'pid') throw new Error('consent-unavailable: unsupported lease topology');
    const id = consentPairId(from, to);
    ensureDir(negotiationDir(paths, id));
    const now = clock ?? Date.now();
    const index = consentIndex(id,now);
    return lock(registryLock, () => lock(negotiationLock(id), () => {
      if (index.stamp !== consentStamp(id)) throw Error('consent-unavailable: journal changed before admission');
      const append = (body: unknown, type: H2AJournalPayload['type'] = 'event'): void => {
        const event = {id:'consent:' + computeHash({body,previous:index.last?.contentHash,now}),type,actor:{instance:to,role:'AGENTS' as const,scope:'drive-consent'},negotiationId:id,createdAt:new Date(now).toISOString(),body};
        const entry = index.last ? appendJournalEntry(index.last,event) : createJournalEntry(event);
        const fd = openSync(negotiationJournalFile(paths,id), 'a', 0o600);
        try { appendFileSync(fd, JSON.stringify(entry) + '\n', 'utf8'); fsyncSync(fd); } finally { closeSync(fd); }
        for (const dir of [negotiationDir(paths, id), paths.negotiations]) {
          const d = openSync(dir, 'r'); try { fsyncSync(d); } finally { closeSync(d); }
        }
        indexConsentEntry(index,entry);
        index.stamp = consentStamp(id);
        cacheConsentIndex(sharedConsentKey(id), index);
      };
      return fn(index.entries, append, now, index);
    }, lockOpts), lockOpts);
  }

  function consentError(error: unknown): ConsentProjection {
    const message = error instanceof Error ? error.message : String(error);
    return {decision:{ok:false,reason:/corrupt journal|JSON/.test(message)?'consent-invalid':'consent-unavailable'},anomalies:[message],requests:0,limit:DRIVE_CONSENT_LIMIT};
  }
  function findDriveConsent(from: string, to: string, clock?: number): ConsentProjection {
    try {
      const now = clock ?? Date.now();
      const index = consentIndex(consentPairId(from,to),now);
      const result = projectConsent({findInstance,listInstanceKeys,listKeyEvents},from,to,index.entries,now);
      if (!result.decision.ok && result.decision.reason === 'unauthorized') return result;
      if (readOnly || lockMode !== 'pid') throw Error('consent-unavailable: admission store unavailable');
      return result;
    } catch(error) { return consentError(error); }
  }

  function recordDriveConsentEnvelope(event: H2AJournalPayload<unknown>, clock?: number): ConsentProjection {
    if (!evidence(event.body)) throw new Error('consent-invalid: malformed evidence');
    const body = event.body;
    const from = body.payload.from, to = body.payload.to;
    if (typeof from !== 'string' || typeof to !== 'string' || event.negotiationId !== consentPairId(from,to)) throw new Error('consent-invalid: pair');
    const p = body.payload;
    const matchesRequest = (e: H2AJournalEntry<unknown>): boolean => evidence(e.body) &&
      e.body.payload.kind === 'h2a.drive.consent.request' &&
      e.body.payload.requestId === p.requestId && computeHash(e.body.payload) === p.requestHash;
    const needsWitness = p.kind !== 'h2a.drive.consent.request' &&
      (!(p.kind === 'h2a.drive.consent.revocation' && p.pair === true) ||
        (typeof p.requestId === 'string' && typeof p.requestHash === 'string'));
    // Pre-read any pruned witness chain outside registryLock; consentTransaction's stamp check catches concurrent writes.
    let preHistory: H2AJournalEntry<unknown>[] | undefined;
    if (needsWitness) {
      const preIndex = consentIndex(event.negotiationId, clock ?? Date.now());
      if (!preIndex.entries.some(matchesRequest)) preHistory = readDriveConsentChain(from, to);
    }
    return consentTransaction(from,to,(entries,append,now,index)=>{
      if (p.kind === 'h2a.drive.consent.request') {
        const created = instant(p.createdAt);
        if (!Number.isFinite(created) || Math.abs(created-now) > H2A_DEFAULT_MAX_SKEW_MS) throw new Error('consent-invalid: request clock skew');
      } else if (needsWitness) {
        if (!entries.some(matchesRequest)) {
          const history = preHistory ?? readDriveConsentChain(from,to);
          if (!history.some(matchesRequest) && !(p.kind === 'h2a.drive.consent.revocation' && p.pair === true)) throw new Error('consent-invalid: orphan evidence');
          entries.push(...history.filter(e => evidence(e.body) && e.body.payload.requestId === p.requestId));
        }
      }
      // The receipt timestamp is always assigned here, never by the caller.
      const candidate = {...event,createdAt:new Date(now).toISOString()};
      const previous = index.last;
      const entry = previous ? appendJournalEntry(previous,candidate) : createJournalEntry(candidate);
      const result = projectConsent({findInstance,listInstanceKeys,listKeyEvents},from,to,[...entries,entry],now);
      if (result.anomalies.includes(event.id)) throw new Error('consent-invalid: rejected evidence');
      const by=body.signature.by;
      const expected = body.payload.kind==='h2a.drive.consent.request' ? from : to;
      if (!(by===expected || (body.payload.kind==='h2a.drive.consent.revocation' && by===from)) || !verified({findInstance,listInstanceKeys,listKeyEvents},body.payload,body.signature,by)) throw new Error('consent-invalid: signer');
      // append assigns a local event id; full signed body remains immutable.
      if (!entries.some(e=>computeHash(e.body)===computeHash(body))) append(body,event.type);
      append({kind:'drive-consent.audit',observedAt:now,decision:result.decision,limit:DRIVE_CONSENT_LIMIT});
      return result;
    },clock);
  }
  function commitDriveConsentAdmission(payload: H2ADriveInstructionPayload, signature: H2ASignature, clock?: number): H2ADriveAuthorizeResult | {ok:false;reason:'replayed'|'bad-signature'} {
    try { return consentTransaction(payload.from,payload.to,(entries,append,now,index)=>{
      const result = projectConsent({findInstance,listInstanceKeys,listKeyEvents},payload.from,payload.to,entries,now);
      const authority = authorizeDrive({findInstance,findDriveConsent:()=>result},payload,{now});
      if (authority.ok && !('via' in authority)) return authority;
      if (!authority.ok) { append({kind:'drive-consent.audit',observedAt:now,decision:authority,limit:DRIVE_CONSENT_LIMIT}); return authority; }
      if (!result.decision.ok) { append({kind:'drive-consent.audit',observedAt:now,decision:result.decision,limit:DRIVE_CONSENT_LIMIT}); return result.decision; }
      if (!verified({findInstance,listInstanceKeys,listKeyEvents},payload,signature,payload.from)) return {ok:false as const,reason:'bad-signature' as const};
      const admissionId=computeHash({from:payload.from,to:payload.to,nonce:payload.nonce});
      if(index.admissions.has(admissionId)) return {ok:false as const,reason:'replayed' as const};
      append({kind:'drive-consent.audit',event:'drive-admitted',observedAt:now,admissionId,payloadHash:computeHash(payload),instructionHash:computeHash(payload.instruction),decision:result.decision,execution:'unknown',limit:DRIVE_CONSENT_LIMIT});
      return result.decision;
    },clock); } catch(error) { return consentError(error).decision; }
  }

  function asPlainRecord(value: unknown): Record<string, unknown> | undefined {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return undefined;
    }
    return value as Record<string, unknown>;
  }

  function addScopeValue(scopes: Set<string>, value: unknown): void {
    if (typeof value === "string" && value.length > 0) {
      scopes.add(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) addScopeValue(scopes, item);
      return;
    }
    const nested = asPlainRecord(value);
    if (nested) addScopeValue(scopes, nested.scope);
  }

  function collectDecisionScopes(
    record: H2ANegotiationRecord,
    entries: readonly H2AJournalEntry<unknown>[],
    artifact?: unknown
  ): string[] {
    const scopes = new Set<string>([record.scope]);
    const addArtifactScopes = (candidate: unknown): void => {
      const body = asPlainRecord(candidate);
      if (!body) return;
      addScopeValue(scopes, body.scope);
      addScopeValue(scopes, body.aval);
      addScopeValue(scopes, body.scopeAval);
    };
    for (const entry of entries) {
      const body = asPlainRecord(entry.body);
      if (body && "artifact" in body) addArtifactScopes(body.artifact);
    }
    addArtifactScopes(artifact);
    return [...scopes];
  }

  function collectDeclarations(
    entries: readonly H2AJournalEntry<unknown>[]
  ): H2ADeclarationInteret[] {
    return entries
      .map((entry) => entry.body)
      .filter(isH2ADeclarationInteret);
  }

  function collectControleFlags(
    entries: readonly H2AJournalEntry<unknown>[]
  ): string[] {
    const subjects = new Set<string>();
    for (const entry of entries) {
      if (entry.actor.role !== "CONTROL") continue;
      const body = asPlainRecord(entry.body);
      if (!body) continue;
      const subject = body.subject;
      if (typeof subject !== "string" || subject.length === 0) continue;
      if (
        body.kind === "postureConflit" ||
        body.kind === "conflitInteret" ||
        body.postureConflit === "conflit-declarable" ||
        body.conflitInteret === true
      ) {
        subjects.add(subject);
      }
    }
    return [...subjects];
  }

  function derivePosturesConflitFor(
    record: H2ANegotiationRecord,
    entries: readonly H2AJournalEntry<unknown>[],
    artifact?: unknown
  ): H2APostureConflitResult[] {
    const declarations = collectDeclarations(entries);
    const controleFlags = collectControleFlags(entries);
    const subjects: string[] = [];
    const seen = new Set<string>();
    const addSubject = (subject: string): void => {
      if (seen.has(subject)) return;
      seen.add(subject);
      subjects.push(subject);
    };

    for (const signer of record.requiredSigners ?? []) addSubject(signer);
    for (const declaration of declarations) addSubject(declaration.subject);
    for (const subject of controleFlags) addSubject(subject);

    const decisionScopes = collectDecisionScopes(record, entries, artifact);
    return subjects.map((subject) =>
      derivePostureConflit(subject, {
        declarations,
        ownScopes: findInstance(subject)?.scopes ?? [],
        decisionScopes,
        signers: record.requiredSigners ?? [],
        controleFlags
      })
    );
  }

  function findInstanceBySubject(subject: string): H2AActorRegistration | undefined {
    return listInstances().find(
      (entry) => entry.id === subject || entry.instance === subject
    );
  }

  function subjectScopesBySubject(): Record<string, readonly string[]> {
    const out: Record<string, readonly string[]> = {};
    for (const registration of listInstances()) {
      const scopes = registration.scopes ?? [];
      out[registration.id] = scopes;
      out[registration.instance] = scopes;
    }
    return out;
  }

  function publicKeysBySubject(): Record<string, readonly string[]> {
    const out: Record<string, readonly string[]> = {};
    for (const registration of listInstances()) {
      const keys = listInstanceKeys(registration.id);
      out[registration.id] = keys;
      out[registration.instance] = keys;
    }
    return out;
  }

  function deriveDecisionDossierFor(
    record: H2ANegotiationRecord,
    entries: readonly H2AJournalEntry<unknown>[],
    artifact?: unknown
  ): H2ADecisionDossier {
    const recordForDossier =
      artifact === undefined
        ? record
        : { ...record, currentArtifactHash: computeHash(artifact) };
    return deriveDecisionDossierCore({
      record: recordForDossier,
      journal: entries,
      subjectScopes: subjectScopesBySubject(),
      controleFlags: collectControleFlags(entries)
    });
  }

  function derivePostureConfianceFor(
    record: H2ANegotiationRecord,
    entries: readonly H2AJournalEntry<unknown>[],
    artifact?: unknown
  ): H2APostureConfianceResult {
    return derivePostureConfianceCore({
      record,
      journal: entries,
      dossier: deriveDecisionDossierFor(record, entries, artifact),
      publicKeys: publicKeysBySubject(),
      subjectScopes: subjectScopesBySubject(),
      decisionScopes: collectDecisionScopes(record, entries, artifact)
    });
  }

  function deriveDecisionDossier(
    negotiationId: string,
    options: { presenter?: string; advisoryGate?: boolean; eventId?: string } = {}
  ): H2ADerivedDecisionDossier {
    const record = readNegotiation(negotiationId);
    if (!record) {
      throw new Error(`Negotiation not found: ${negotiationId}`);
    }
    const entries = readNegotiationJournalUnlocked(negotiationId);
    const declarations = collectDeclarations(entries);
    const controleFlags = collectControleFlags(entries);
    const subjectScopes = subjectScopesBySubject();
    const dossier = deriveDecisionDossierCore({
      record,
      journal: entries,
      subjectScopes,
      controleFlags
    });
    const result: H2ADerivedDecisionDossier = {
      negotiationId,
      dossier,
      dossierHash: computeHash(dossier)
    };

    if (!options.presenter) {
      return result;
    }

    const presenterRegistration = findInstanceBySubject(options.presenter);
    const presenterBias = evaluatePresenterBias(options.presenter, {
      declarations,
      ownScopes: presenterRegistration?.scopes ?? [],
      decisionScopes: collectDecisionScopes(record, entries),
      signers: record.requiredSigners ?? [],
      controleFlags
    });
    if (!presenterBias.biased || options.advisoryGate !== true) {
      return { ...result, presenterBias };
    }

    const advisoryEvent = appendNegotiationEvent(negotiationId, {
      id: options.eventId ?? `evt-presenterBias-${Date.now().toString(36)}`,
      type: "escalate",
      actor: { instance: "h2a-cli", role: "MANDATAIRE", scope: record.scope },
      body: {
        kind: "escalation",
        channel: "alert",
        payload: {
          kind: "presenterBias",
          subject: presenterBias.subject,
          postureConflit: presenterBias.posture.postureConflit,
          criteres: presenterBias.posture.criteres,
          disclosureMode: presenterBias.posture.disclosureMode,
          masqueImpactCollectif: presenterBias.posture.masqueImpactCollectif,
          requiredBodyKind: H2A_DECLARATION_INTERET_BODY_KIND,
          disposition: "route-escalate"
        }
      },
      createdAt: new Date().toISOString()
    });
    return { ...result, presenterBias, advisoryEvent };
  }

  function derivePostureConfiance(negotiationId: string): H2APostureConfianceResult {
    const record = readNegotiation(negotiationId);
    if (!record) {
      throw new Error(`Negotiation not found: ${negotiationId}`);
    }
    return derivePostureConfianceFor(record, readNegotiationJournalUnlocked(negotiationId));
  }

  function declareConflitInteret(
    negotiationId: string,
    declaration: H2ADeclarationInteret,
    options: { eventId?: string } = {}
  ): H2AJournalEntry<H2ADeclarationInteret> {
    if (!isH2ADeclarationInteret(declaration)) {
      throw new Error(
        `${H2A_DECLARATION_INTERET_BODY_KIND}: invalid declaration body`
      );
    }
    const record = readNegotiation(negotiationId);
    if (!record) {
      throw new Error(`Negotiation not found: ${negotiationId}`);
    }
    const registration = findInstance(declaration.subject);
    const role = (registration?.roles?.[0] ?? "CONDUCTOR") as H2ARole;
    const scope = registration?.scopes?.[0] ?? record.scope;
    return appendNegotiationEvent(negotiationId, {
      id: options.eventId ?? `evt-declaration-interet-${Date.now().toString(36)}`,
      type: "event",
      actor: { instance: declaration.subject, role, scope },
      body: declaration,
      createdAt: declaration.at
    });
  }

  function derivePosturesConflit(negotiationId: string): H2APostureConflitResult[] {
    const record = readNegotiation(negotiationId);
    if (!record) {
      throw new Error(`Negotiation not found: ${negotiationId}`);
    }
    return derivePosturesConflitFor(record, readNegotiationJournalUnlocked(negotiationId));
  }

  function stabilizeNegotiation(
    negotiationId: string,
    options: { eventId?: string } = {}
  ) {
    if (isConsentId(negotiationId) || readNegotiation(negotiationId)?.subject === "drive-consent") throw new Error("Cannot stabilize drive-consent");
    ensureDir(negotiationDir(paths, negotiationId));
    return lock(
      negotiationLock(negotiationId),
      () => {
        const record = readNegotiation(negotiationId);
        if (!record) {
          throw new Error(`Negotiation not found: ${negotiationId}`);
        }
        if (record.status === "stabilized") {
          throw new Error(`Negotiation already stabilized: ${negotiationId}`);
        }
        if (!Array.isArray(record.requiredSigners) || record.requiredSigners.length === 0) {
          throw new Error(`Negotiation ${negotiationId} has no requiredSigners`);
        }

        const entries = readNegotiationJournalUnlocked(negotiationId);

        const byHash = new Map<string, Map<string, H2ASignature>>();
        for (const entry of entries) {
          const body = (entry as { body?: { kind?: string; artifactHash?: string; signature?: H2ASignature } }).body;
          if (!body || body.kind !== "signature") continue;
          if (typeof body.artifactHash !== "string" || !body.signature) continue;

          const signer = entry.actor.instance;
          const sig = body.signature;
          if (sig.by !== signer) {
            throw new Error(
              `Negotiation ${negotiationId}: signature by ${sig.by} does not match actor.instance ${signer}`
            );
          }

          const registration = findInstance(signer);
          if (!registration) {
            throw new Error(`Negotiation ${negotiationId}: signer ${signer} is not registered`);
          }
          const keys = registration.publicKeys ?? [];
          if (keys.length === 0) {
            throw new Error(
              `Negotiation ${negotiationId}: signer ${signer} has no publicKeys in the registry`
            );
          }

          const verified = keys.some((pem) =>
            verifyCanonical({ artifactHash: body.artifactHash }, sig, pem)
          );
          if (!verified) {
            throw new Error(
              `Negotiation ${negotiationId}: signature by ${signer} fails verification against registered keys`
            );
          }

          const bucket = byHash.get(body.artifactHash) ?? new Map<string, H2ASignature>();
          bucket.set(signer, sig);
          byHash.set(body.artifactHash, bucket);
        }

        const required = new Set(record.requiredSigners);
        let winningHash: string | undefined;
        for (const [hash, bucket] of byHash) {
          const have = new Set(bucket.keys());
          const allPresent = [...required].every((id) => have.has(id));
          if (allPresent) {
            winningHash = hash;
            break;
          }
        }

        if (!winningHash) {
          const summary = [...byHash].map(
            ([hash, bucket]) => `${hash} signed by ${[...bucket.keys()].join(",")}`
          );
          throw new Error(
            `Negotiation ${negotiationId}: no artifactHash has the full quorum (${record.requiredSigners.join(",")}). Collected: ${summary.join(" | ")}`
          );
        }

        // Walk back through the journal to find the offer/counter event whose body.artifact
        // hashes to the winning artifactHash. We then persist that artifact JSON to its
        // immutable target file (DEC-031 + DEC-033).
        let winningArtifact: unknown | undefined;
        for (const entry of entries) {
          const body = (entry as { body?: { artifact?: unknown } }).body;
          if (!body || body.artifact === undefined) continue;
          if (computeHash(body.artifact) === winningHash) {
            winningArtifact = body.artifact;
            break;
          }
        }
        if (winningArtifact === undefined) {
          throw new Error(
            `stabilizeNegotiation: no offer/counter event matches the winning artifactHash ${winningHash}`
          );
        }

        // Authority check (DEC-035): every signer of the winning artifactHash
        // must hold at least one role allowed by H2A_AUTHORITY_MATRIX for the
        // artifact's declared kind. Unknown/missing kinds emit a stderr warning
        // and skip the check (V1 permissive on extension).
        const winningKind = (typeof winningArtifact === "object" && winningArtifact !== null
          ? ((winningArtifact as { kind?: unknown }).kind as unknown)
          : undefined);
        const knownKind =
          typeof winningKind === "string" &&
          (H2A_ARTIFACT_KINDS as readonly string[]).includes(winningKind)
            ? (winningKind as H2AArtifactKind)
            : undefined;

        if (knownKind) {
          const signersBucket = byHash.get(winningHash);
          if (signersBucket) {
            for (const signer of signersBucket.keys()) {
              const reg = findInstance(signer);
              const roles: H2ARole[] = (reg?.roles ?? []) as H2ARole[];
              const allowed = roles.some((role) => canSignArtifactKind(role, knownKind));
              if (!allowed) {
                throw new Error(
                  `Negotiation ${negotiationId}: signer ${signer} is not authorized to sign artifact kind ${knownKind} (roles: [${roles.join(",")}]); allowed roles: [${H2A_AUTHORITY_MATRIX[knownKind].roles.join(",")}]`
                );
              }
            }
          }
        } else {
          process.stderr.write(
            `h2a stabilize: negotiation ${negotiationId} artifact ${winningHash} has no recognizable kind; skipping authority check (DEC-035)\n`
          );
        }

        const artifactPath = resolveStabilizedArtifactPath(paths, winningArtifact, winningHash);
        ensureDir(dirname(artifactPath));
        try {
          writeFileSync(
            artifactPath,
            `${JSON.stringify(winningArtifact, null, 2)}\n`,
            { encoding: "utf8", flag: "wx" }
          );
        } catch (err) {
          const e = err as NodeJS.ErrnoException;
          if (e.code === "EEXIST") {
            throw new Error(
              `stabilizeNegotiation: stabilized artifact already on disk at ${artifactPath}`
            );
          }
          throw err;
        }

        // Inline append + status update (we already hold the per-negotiation
        // lock, so we cannot recurse into the wrapped helpers).
        const journalFile = negotiationJournalFile(paths, negotiationId);
        let entriesForAppend = readNegotiationJournalUnlocked(negotiationId);
        const advisoryEvents: H2AJournalEntry<unknown>[] = [];
        const posturesConflit = derivePosturesConflitFor(
          record,
          entriesForAppend,
          winningArtifact
        ).filter(
          (posture) =>
            posture.postureConflit === "conflit-declarable" &&
            record.requiredSigners.includes(posture.subject)
        );
        for (const [index, posture] of posturesConflit.entries()) {
          const previousAdvisory = entriesForAppend[entriesForAppend.length - 1];
          const advisoryPayload: H2AJournalPayload<unknown> = {
            id: `evt-postureConflit-${index}-${Date.now().toString(36)}`,
            type: "escalate",
            actor: { instance: "h2a-cli", role: "MANDATAIRE", scope: record.scope },
            body: {
              kind: "escalation",
              channel: "alert",
              payload: {
                kind: "postureConflit",
                subject: posture.subject,
                postureConflit: posture.postureConflit,
                criteres: posture.criteres,
                disclosureMode: posture.disclosureMode,
                masqueImpactCollectif: posture.masqueImpactCollectif,
                requiredBodyKind: H2A_DECLARATION_INTERET_BODY_KIND,
                disposition: "route-escalate"
              }
            },
            createdAt: new Date().toISOString()
          };
          const advisoryEvent = previousAdvisory
            ? appendJournalEntry(previousAdvisory, advisoryPayload)
            : createJournalEntry(advisoryPayload);
          appendJsonl(journalFile, advisoryEvent);
          advisoryEvents.push(advisoryEvent);
          entriesForAppend = [...entriesForAppend, advisoryEvent];
        }

        const postureConfiance = derivePostureConfianceFor(
          record,
          entriesForAppend,
          winningArtifact
        );
        if (postureConfiance.postureConfiance !== "etablie") {
          const previousAdvisory = entriesForAppend[entriesForAppend.length - 1];
          const advisoryPayload: H2AJournalPayload<unknown> = {
            id: `evt-postureConfiance-${Date.now().toString(36)}`,
            type: "escalate",
            actor: { instance: "h2a-cli", role: "MANDATAIRE", scope: record.scope },
            body: {
              kind: "escalation",
              channel: "alert",
              payload: {
                kind: "postureConfiance",
                postureConfiance: postureConfiance.postureConfiance,
                dossierHash: postureConfiance.dossierHash,
                attentionAttested: postureConfiance.attentionAttested,
                noUndisclosedCollectiveConflict:
                  postureConfiance.noUndisclosedCollectiveConflict,
                missingAttestations: postureConfiance.missingAttestations,
                staleAttestations: postureConfiance.staleAttestations,
                undisclosedConflicts: postureConfiance.undisclosedConflicts,
                disclosedConflicts: postureConfiance.disclosedConflicts,
                reasons: postureConfiance.reasons,
                disposition: "advisory-only"
              }
            },
            createdAt: new Date().toISOString()
          };
          const advisoryEvent = previousAdvisory
            ? appendJournalEntry(previousAdvisory, advisoryPayload)
            : createJournalEntry(advisoryPayload);
          appendJsonl(journalFile, advisoryEvent);
          advisoryEvents.push(advisoryEvent);
          entriesForAppend = [...entriesForAppend, advisoryEvent];
        }

        const previous = entriesForAppend[entriesForAppend.length - 1];
        const finalPayload: H2AJournalPayload<unknown> = {
          id: options.eventId ?? `evt-stabilize-${Date.now().toString(36)}`,
          type: "event",
          actor: { instance: "h2a-cli", role: "MANDATAIRE", scope: record.scope },
          body: {
            kind: "stabilized",
            artifactHash: winningHash,
            signers: record.requiredSigners,
            artifactPath
          },
          createdAt: new Date().toISOString()
        };
        const finalEvent = previous
          ? appendJournalEntry(previous, finalPayload)
          : createJournalEntry(finalPayload);
        appendJsonl(journalFile, finalEvent);

        const updated: H2ANegotiationRecord = {
          ...record,
          status: "stabilized",
          currentArtifactHash: winningHash
        };
        writeFileSync(
          negotiationStateFile(negotiationId),
          `${JSON.stringify(updated, null, 2)}\n`,
          "utf8"
        );

        return {
          record: updated,
          artifactHash: winningHash,
          signers: record.requiredSigners,
          finalEvent,
          advisoryEvents,
          artifactPath
        };
      },
      lockOpts
    );
  }

  function envelopeFile(dir: string, envelopeId: string): string {
    // DEC-062: envelope ids can contain `:` (e.g. `env:hello`), sanitize.
    return join(dir, `${safePathSegment(envelopeId)}.json`);
  }

  // Readers do not take the writer lock. Publish a complete file with one rename;
  // the .tmp suffix keeps unfinished bytes out of inbox/outbox discovery.
  function publishEnvelope(file: string, envelope: H2AEnvelope): void {
    const temp = `${file}.${randomUUID()}.tmp`;
    const fd = openSync(temp, "wx");
    try {
      try { writeFileSync(fd, JSON.stringify(envelope, null, 2), "utf8"); }
      finally { closeSync(fd); }
      renameSync(temp, file);
    } finally {
      if (existsSync(temp)) unlinkSync(temp);
    }
  }

  function readEnvelopesFrom(dir: string, groups?: InboxGroups): H2AEnvelope[] {
    const entry = groups && lstatSync(dir, { throwIfNoEntry: false });
    if (groups ? !entry : !existsSync(dir)) return [];
    if (entry && !entry.isDirectory()) throw new Error("Invalid inbox directory");
    const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
    const out: H2AEnvelope[] = [];
    for (const file of files) {
      const path = join(dir, file);
      if (groups) {
        const stat = lstatSync(path);
        if (!stat.isFile() || stat.nlink !== 1) throw new Error("Invalid inbox file");
      }
      const bytes = readFileSync(path);
      const parsed = JSON.parse(bytes.toString("utf8"));
      if (groups) {
        if (!isH2AEnvelope(parsed) || !parsed.id || path !== envelopeFile(dir, parsed.id)) throw new Error("Incomplete inbox");
        const copies = groups.get(parsed.id) ?? [];
        copies.push({ file: path, bytes, envelope: parsed });
        groups.set(parsed.id, copies);
      } else if (isH2AEnvelope(parsed)) {
        out.push(parsed as H2AEnvelope);
      }
    }
    return out;
  }

  function putInboxMessage(actor: string, envelope: H2AEnvelope): void {
    assertWritable("putInboxMessage");
    const validation = validateH2AEnvelope(envelope);
    if (!validation.ok) {
      throw new Error("putInboxMessage: invalid H2A envelope — " + validation.errors.join("; "));
    }
    const dir = inboxDir(paths, actor);
    ensureDir(dir);
    lock(
      inboxLock(actor),
      () => {
        publishEnvelope(envelopeFile(dir, envelope.id), envelope);
      },
      lockOpts
    );
  }

  // Every dir an actor's inbox may live in: its canonical (case-folded) dir plus
  // the raw pre-fix dir, for the actor and each legacy identity alias. Reading
  // the raw form recovers envelopes deposited before the case-fold fix; writes
  // always target the canonical dir, so the raw dirs drain as messages are popped.
  function inboxSourceDirs(actor: string, scanned?: readonly H2AIdentityAlias[]): string[] {
    // A legacy alias (`host:<cwd-leaf>`) is shared by every agent that ever
    // connected in that workspace, so a later (de-collisioned) peer must NOT
    // read the OWNER's legacy inbox. Owner = the FIRST claimant of that
    // legacyInstance (earliest alias `at`). `adoptedKeyring` can't gate this — a
    // fresh first connect has adoptedKeyring:false too. This keeps the legit
    // "read your own migrated inbox" while closing the cross-read.
    const indexedAliases = scanned ? undefined : lookupLaunchRows<H2AIdentityAlias>(
      join(paths.root, "identity", "aliases.jsonl"), "aliases", launchLookupKey("instance", actor));
    // Both filters must see exactly the same valid rows as the notification scan.
    const allAliases = scanned ?? (indexedAliases === undefined ? listIdentityAliases(paths.root) : undefined);
    const ownedLegacy = (indexedAliases ?? allAliases!.filter(a => a.instance === actor))
      .filter((a) => legacyAliasOwner(paths.root, a.legacyInstance, allAliases)?.instance === actor)
      .map((a) => a.legacyInstance);
    const dirs = new Set<string>();
    for (const handle of [actor, ...ownedLegacy]) {
      dirs.add(inboxDir(paths, handle));
      dirs.add(inboxDirRaw(paths, handle));
    }
    return [...dirs];
  }

  const inboxRevisions = new Map<string, number>();
  const observedSources = new Map<string, string[]>();
  let checkedAliases: (ReturnType<typeof readIdentityAliasLog> & { stamp: JournalStamp; reported?: boolean }) | undefined;
  function scanInboxGroups(actor: string): InboxGroups {
    const aliases = join(paths.root, "identity", "aliases.jsonl");
    const stamp = () => lstatSync(aliases, { bigint: true, throwIfNoEntry: false });
    let before = stamp();
    function appended(): boolean {
      const after = stamp();
      if (before && after ? sameJournalStamp(before, after) : before === after) return false;
      // Only growth of the same regular file admits a retry.
      if (!before || !after?.isFile() || before.dev !== after.dev || before.ino !== after.ino || after.size <= before.size)
        throw new Error("Unstable inbox aliases");
      before = after;
      return true;
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      if (before && !before.isFile()) throw new Error("Invalid alias log");
      if (!before) {
        checkedAliases = undefined;
      } else if (checkedAliases && sameJournalStamp(before, checkedAliases.stamp)) {
        accessSync(aliases, constants.R_OK);
      } else {
        const parsed = readIdentityAliasLog(aliases);
        if (appended()) continue;
        checkedAliases = { stamp: before, ...parsed };
      }
      // Absence at both checks means the actor has only its own inbox.
      const groups: InboxGroups = new Map(), dirs = inboxSourceDirs(actor, checkedAliases?.rows ?? []);
      for (const dir of dirs) readEnvelopesFrom(dir, groups);
      if (appended()) continue;
      if (checkedAliases && !checkedAliases.reported) {
        reportAliasRows(checkedAliases);
        checkedAliases.reported = true;
      }
      observedSources.set(actor, dirs);
      return groups;
    }
    throw new Error("Unstable inbox aliases");
  }

  function readInbox(actor: string): H2AEnvelope[] {
    return mergeInboxDedup(inboxSourceDirs(actor).map((dir) => readEnvelopesFrom(dir)));
  }

  function popInboxMessage(actor: string, envelopeId: string): H2AEnvelope | undefined {
    const dirs = inboxSourceDirs(actor);
    for (const dir of dirs) ensureDir(dir);
    return lock(
      inboxLock(actor),
      () => {
        // Delete the id from EVERY source dir (canonical + raw + alias), not just
        // the first: the same envelope can sit in the canonical and the raw/legacy
        // dir at once, and a single-delete leaves the copy to resurface on the
        // next read. Return the first copy found.
        let found: H2AEnvelope | undefined;
        for (const dir of dirs) {
          const file = envelopeFile(dir, envelopeId);
          if (!existsSync(file)) continue;
          if (found === undefined) {
            found = JSON.parse(readFileSync(file, "utf8")) as H2AEnvelope;
          }
          unlinkSync(file);
          inboxRevisions.set(dir, (inboxRevisions.get(dir) ?? 0) + 1);
        }
        return found;
      },
      lockOpts
    );
  }

  function putOutboxMessage(actor: string, envelope: H2AEnvelope): void {
    const validation = validateH2AEnvelope(envelope);
    if (!validation.ok) {
      throw new Error("putOutboxMessage: invalid H2A envelope — " + validation.errors.join("; "));
    }
    const dir = outboxDir(paths, actor);
    ensureDir(dir);
    lock(
      outboxLock(actor),
      () => {
        publishEnvelope(envelopeFile(dir, envelope.id), envelope);
      },
      lockOpts
    );
  }

  function readOutbox(actor: string): H2AEnvelope[] {
    // canonical + raw fallback (like the inbox) so pre-case-fold outbox copies
    // stay visible; deduped by envelope id.
    const dirs = new Set([outboxDir(paths, actor), outboxDirRaw(paths, actor)]);
    return mergeInboxDedup([...dirs].map((dir) => readEnvelopesFrom(dir)));
  }

  // DEC-070: validated routing to a subagent address. Unlike the raw mailbox
  // put (which accepts any actor string), this asserts the subagent binding is
  // registered before delivery, so an envelope can never be routed to a
  // subagent that does not exist. Mailbox dirs are already safePathSegment-safe
  // for the `~` separator (DEC-062/068), so the address routes unchanged.
  function routeToSubagent(
    subagentId: string,
    envelope: H2AEnvelope,
    mailbox: "inbox" | "outbox" = "inbox"
  ): void {
    if (!findSubagent(subagentId)) {
      throw new Error(`Subagent not registered: ${subagentId}`);
    }
    if (subagentStatus(subagentId) === "revoked") {
      throw new Error(`Subagent revoked: ${subagentId}`);
    }
    if (mailbox === "outbox") putOutboxMessage(subagentId, envelope);
    else putInboxMessage(subagentId, envelope);
    lock(
      registryLock,
      () =>
        appendSubagentAudit({
          subagent: subagentId,
          type: "routed",
          at: new Date().toISOString(),
          envelopeId: envelope.id,
          mailbox
        }),
      lockOpts
    );
  }

  // DEC-070: parent fan-in — every registered subagent of a parent plus its
  // inbox, so the parent (or an auditor) sees what was routed to each subagent.
  // This is the "individually auditable" half of DEC-008's V2 goal.
  function readSubagentInboxes(
    parentInstance: string
  ): Array<{ subagent: string; envelopes: H2AEnvelope[] }> {
    return listSubagentsOf(parentInstance).map((b) => ({
      subagent: b.id,
      envelopes: readInbox(b.id)
    }));
  }

  const store: LocalStore = {
    paths,
    registerInstance,
    listInstances,
    findInstance,
    addInstanceKey,
    listInstanceKeys,
    listKeyEvents,
    readDriveConsentChain, findDriveConsent, recordDriveConsentEnvelope, commitDriveConsentAdmission,
    revokeInstanceKey,
    grantOrgMembership,
    listOrgMembership,
    offboardInstance,
    listOffboards,
    registerSubagent,
    listSubagents,
    findSubagent,
    listSubagentsOf,
    openNegotiation,
    readNegotiation,
    updateNegotiationStatus,
    appendNegotiationEvent,
    readNegotiationJournal,
    readNegotiationJournalTail,
    declareConflitInteret,
    derivePosturesConflit,
    deriveDecisionDossier,
    derivePostureConfiance,
    stabilizeNegotiation,
    putInboxMessage,
    putInboxMessageAsync,
    readInbox,
    scanInboxGroups(actor) {
      try { return scanInboxGroups(actor); } catch { throw new Error("Incomplete inbox scan"); }
    },
    inboxRevision: actor => observedSources.get(actor)?.reduce((n, dir) => n + (inboxRevisions.get(dir) ?? 0), 0) ?? 0,
    popInboxMessage,
    putOutboxMessage,
    readOutbox,
    routeToSubagent,
    readSubagentInboxes,
    readSubagentAudit,
    readSubagentAuditOf,
    subagentStatus,
    revokeSubagent,
    acquireMutationLocksForToolAsync
  };
  store.registerInstance = (...args: Parameters<LocalStore['registerInstance']>) => {
    assertWritable('registerInstance');
    return withWriterMutation(paths.root, 'registry', () => registerInstance(...args));
  };
  store.addInstanceKey = (...args: Parameters<LocalStore['addInstanceKey']>) => {
    assertWritable('addInstanceKey');
    return withWriterMutation(paths.root, 'registry', () => addInstanceKey(...args));
  };
  store.revokeInstanceKey = (...args: Parameters<LocalStore['revokeInstanceKey']>) => {
    assertWritable('revokeInstanceKey');
    return withWriterMutation(paths.root, 'registry', () => revokeInstanceKey(...args));
  };
  store.grantOrgMembership = (...args: Parameters<LocalStore['grantOrgMembership']>) => {
    assertWritable('grantOrgMembership');
    return withWriterMutation(paths.root, 'registry', () => grantOrgMembership(...args));
  };
  store.offboardInstance = (...args: Parameters<LocalStore['offboardInstance']>) => {
    assertWritable('offboardInstance');
    return withWriterMutation(paths.root, 'registry', () => offboardInstance(...args));
  };
  store.registerSubagent = (...args: Parameters<LocalStore['registerSubagent']>) => {
    assertWritable('registerSubagent');
    return withWriterMutation(paths.root, 'registry', () => registerSubagent(...args));
  };
  store.revokeSubagent = (...args: Parameters<LocalStore['revokeSubagent']>) => {
    assertWritable('revokeSubagent');
    return withWriterMutation(paths.root, 'registry', () => revokeSubagent(...args));
  };
  store.openNegotiation = (...args: Parameters<LocalStore['openNegotiation']>) => {
    assertWritable('openNegotiation');
    return withWriterMutation(paths.root, 'negotiations', () => openNegotiation(...args));
  };
  store.updateNegotiationStatus = (...args: Parameters<LocalStore['updateNegotiationStatus']>) => {
    assertWritable('updateNegotiationStatus');
    return withWriterMutation(paths.root, 'negotiations', () => updateNegotiationStatus(...args));
  };
  store.appendNegotiationEvent = <TBody>(...args: Parameters<typeof appendNegotiationEvent<TBody>>) => {
    assertWritable('appendNegotiationEvent');
    return withWriterMutation(paths.root, 'negotiations', () => appendNegotiationEvent<TBody>(...args));
  };
  store.declareConflitInteret = (...args: Parameters<LocalStore['declareConflitInteret']>) => {
    assertWritable('declareConflitInteret');
    return withWriterMutation(paths.root, 'negotiations', () => declareConflitInteret(...args));
  };
  store.deriveDecisionDossier = (...args: Parameters<LocalStore['deriveDecisionDossier']>) => {
    assertWritable('deriveDecisionDossier');
    return withWriterMutation(paths.root, 'negotiations', () => deriveDecisionDossier(...args));
  };
  store.stabilizeNegotiation = (...args: Parameters<LocalStore['stabilizeNegotiation']>) => {
    assertWritable('stabilizeNegotiation');
    return withWriterMutation(paths.root, 'negotiations', () => stabilizeNegotiation(...args));
  };
  store.putInboxMessage = (...args: Parameters<LocalStore['putInboxMessage']>) => {
    assertWritable('putInboxMessage');
    return withWriterMutation(paths.root, 'inbox', () => putInboxMessage(...args));
  };
  store.popInboxMessage = (...args: Parameters<LocalStore['popInboxMessage']>) => {
    assertWritable('popInboxMessage');
    return withWriterMutation(paths.root, 'inbox', () => popInboxMessage(...args));
  };
  store.putOutboxMessage = (...args: Parameters<LocalStore['putOutboxMessage']>) => {
    assertWritable('putOutboxMessage');
    return withWriterMutation(paths.root, 'inbox', () => putOutboxMessage(...args));
  };
  store.routeToSubagent = (...args: Parameters<LocalStore['routeToSubagent']>) => {
    assertWritable('routeToSubagent');
    return withWriterMutation(paths.root, 'inbox', () => routeToSubagent(...args));
  };
  store.recordDriveConsentEnvelope = (...args: Parameters<LocalStore['recordDriveConsentEnvelope']>) => {
    assertWritable('recordDriveConsentEnvelope');
    return withWriterMutation(paths.root, 'consent', () => recordDriveConsentEnvelope(...args));
  };
  store.commitDriveConsentAdmission = (...args: Parameters<LocalStore['commitDriveConsentAdmission']>) => {
    assertWritable('commitDriveConsentAdmission');
    return withWriterMutation(paths.root, 'consent', () => commitDriveConsentAdmission(...args));
  };
  return store;
}
