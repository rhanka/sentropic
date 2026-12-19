import type { PoolClient } from 'pg';
import type { LiveAttempt, LiveKey, LivePhase, LiveRuntime, LiveState } from './records';
import type { PodReport } from './pods';
import type { PackageFences, RemoteSession } from './remote-live';
import type { LiveAdmission } from './admission';
import type { LiveHeavyGate } from './heavy';
import type { CacheIdentity, CacheReceipt } from './cache';
import type { AttemptFence, CandidateFile, HostJob, KeyResolver } from '@sentropic/artifacts/live-host';
import type { IsolateProvenancePolicy, LocalCompletion, LocalPublicationReceipt } from '@sentropic/artifacts/server/publication-live';
import type { Gb1Source } from './gb1-qualification';

export interface LiveStore {
  read(key: LiveKey): Promise<LiveState | undefined>;
  /** Every runtime that is not DORMANT (this environment): the scheduler set and the admission slots after a restart. */
  active(): Promise<Array<{ key: LiveKey; ownerId: string; phase: LivePhase }>>;
  /** Serializes one binding across API replicas. Exceptions roll back state AND release writes. */
  transaction<T>(key: LiveKey, work: (unit: {
    state: LiveState | undefined; save(state: LiveState): void; client?: PoolClient;
  }) => Promise<T>): Promise<T>;
}
export interface LiveBinding {
  generation: number; ownerId: string; headSha: string; healthy: boolean;
  autoPublish: boolean; automaticAuthorized: boolean; releaseId: string | null; releaseCommit: string | null;
  /** Comes from durable branch-creation/publication history, never inferred from a missing pointer. */
  initialUnpublishedBranchEligible: boolean;
}
export interface DraftSnapshot {
  generation: number; revision: string; baseHeadSha: string; treeSha: string; dirty: boolean;
}
export interface SourceSnapshot {
  headSha: string; treeSha: string; lockfile: Uint8Array; cacheIdentity: CacheIdentity;
  /** Trusted, path-filtered staging reference. No forge credentials or environment files. */
  stagingRef: string;
  /** GB1 inputs read at this exact commit, qualified by the builder (`qualifyBuild`), never trusted as a digest. */
  gb1: Gb1Source;
}
export interface LivePorts {
  store: LiveStore;
  /** Live pod slots (r3.5: four on one d2-4 node) shared fairly by users; refusal is `builder_unavailable`. */
  admission: LiveAdmission;
  /** Node client of the cluster-mesh heavy-phase queue: install, pre-bundle, dev start and clean build are admitted in
   * strict FIFO under the node memory budget (cold revive, wake, crash restore and builds alike). */
  heavy: LiveHeavyGate;
  /** Host-owned invitation fence of the binding generation: a monotonic revocation epoch (an invitation is valid only
   * when issued at the current epoch) and the earliest live invitation expiry. */
  invitations: { current(key: LiveKey, generation: number): Promise<{ epoch: number; expiresAt: number | null }> };
  now(): number;
  id(): string;
  /** Records the git binding stored with the admitted host job at its HostJob generation, before any forge read of the
   * build-only run (forge-lease-reader R1); immutable per generation (409 `binding_conflict`). */
  jobBinding(key: LiveKey, jobId: string, generation: number): Promise<void>;
  /** Rechecks binding policy, owner/code rights, generation and sandbox qualification. */
  binding(key: LiveKey): Promise<LiveBinding>;
  /** Records the admitted job's (generation, owner) as the binding view when the host never reconciled
   * (first-write through the reconciled monotonicity rules, so a later live reconcile at the same
   * generation with a different owner stays stale). */
  seedBinding(key: LiveKey, seed: RemoteSession): Promise<PackageFences>;
  /** The frozen seed of a never-reconciled binding, if the binding view is a seed (epochs 0); undefined when
   * the host reconciled or nothing was recorded. Lets a retried build-only reuse the frozen host fence. */
  seedSession(key: LiveKey): Promise<RemoteSession | undefined>;
  forge: {
    head(key: LiveKey): Promise<string>;
    fastForward(key: LiveKey, before: string, after: string): Promise<boolean>;
    reachable(key: LiveKey, headSha: string): Promise<boolean>;
    snapshot(key: LiveKey, headSha: string): Promise<SourceSnapshot>;
  };
  drafts: {
    current(key: LiveKey, generation: number): Promise<DraftSnapshot>;
    /** CAS only an empty overlay to a verified new head; a concurrent edit must refuse. */
    advanceClean(key: LiveKey, expected: DraftSnapshot, headSha: string): Promise<DraftSnapshot>;
    /** Verifies the already-durable encrypted pointer; failure must prevent destructive cleanup. */
    checkpoint(key: LiveKey, draft: DraftSnapshot): Promise<void>;
  };
  pods: {
    /** `adopted` marks a pre-existing pod (never created by this call); `phase`/`creationTimestamp` gate the
     * supervisor probe. A fresh intent never adopts a dead pod: it is deleted and recreated fenced. */
    ensure(key: LiveKey, runtime: LiveRuntime): Promise<{ uid: string; adopted: boolean; phase?: string; creationTimestamp?: string }>;
    remove(key: LiveKey, runtime: LiveRuntime): Promise<void>;
    /** Pod liveness for teardown: a gone, terminal or terminating pod never needs a supervisor quiesce. */
    probe(key: LiveKey, runtime: LiveRuntime): Promise<'active' | 'absent' | 'terminating' | 'terminal'>;
    /** Closed Kubernetes status of the runtime's pod for loss classification, or undefined when the apiserver
     * reports it gone. Fences like every pod read. */
    describe(key: LiveKey, runtime: LiveRuntime): Promise<PodReport | undefined>;
  };
  cache: { acquire(source: SourceSnapshot, runtime: LiveRuntime): Promise<CacheReceipt> };
  /** Trusted supervisor transport: monotonic routeEpoch fences every operation, including delayed requests.
   * Quiesce cancels all older commands and waits for full process-tree termination.
   * Prepare installs dependencies read-only, clears branch npm config and phase-fences relay access.
   */
  worker: {
    prepare(runtime: LiveRuntime, source: SourceSnapshot, cache: CacheReceipt): Promise<void>;
    restore(runtime: LiveRuntime, draft: DraftSnapshot): Promise<void>;
    /** Vite dependency pre-bundle in the pod, a separate supervisor op that must precede `live` in every pod. */
    prebundle(runtime: LiveRuntime): Promise<void>;
    live(runtime: LiveRuntime): Promise<{ revision: string; routeEpoch: number }>;
    quiesce(runtime: LiveRuntime): Promise<void>;
    /** Removes ALL writable phase residue, including dependency overlays and old output. */
    clean(runtime: LiveRuntime): Promise<void | { uid: string }>;
    build(runtime: LiveRuntime, attempt: LiveAttempt): Promise<{ candidateDigest: string }>;
    /** Optional durable retained-output continuation; it never starts a second build. */
    pendingBuild?(runtime: LiveRuntime): Promise<boolean>;
    verify(runtime: LiveRuntime, attempt: LiveAttempt): Promise<void>;
    /** Liveness lease (A-LIVE Amendment 1 §3): one authenticated, fenced frame with no side effect. Without one for
     * 30 minutes the bootstrap kills the process tree and exits. */
    renew(runtime: LiveRuntime): Promise<void>;
  };
  routes: { revoke(key: LiveKey, runtime: LiveRuntime): Promise<void>; ready(key: LiveKey, runtime: LiveRuntime): Promise<void> };
  publication: {
    /** Resolve the binding's pending SG3/SG4 job at its generation, never a caller-supplied SHA or CAS. The host
     * records `fence` (this run and attempt) monotonically; only that attempt's handoff can publish. */
    job(key: LiveKey, jobId: string, fence: AttemptFence): Promise<HostJob>;
    /** Atomic SG4 release/index/receipt writes in the supplied store transaction; never network publication here. */
    commit(unit: { client?: PoolClient }, key: LiveKey, attempt: LiveAttempt, runtime: LiveRuntime): Promise<{ releaseId: string }>;
  };
}

/* CMF-3R — local git.live authority. The authority owns sessions, drafts, jobs and publication; an executor only turns
 * one pinned source into signed output. These are the only contracts between them: no executor receives a pool, a forge
 * credential, a draft key or a receipt key, and none can publish without a fenced completion. */

/** Bounded reads at one pinned commit, under the binding owner's current code right. */
export interface LocalSource {
  readonly commitSha: string; readonly treeSha: string;
  /** Regular files of the pinned tree, as repository paths; metadata only. */
  entries(): Promise<ReadonlyArray<{ path: string; mode: string; size?: number }>>;
  /** UTF-8 text files in request order; a binary, missing or over-limit file refuses the whole read. */
  read(paths: readonly string[]): Promise<ReadonlyArray<{ path: string; text: string }>>;
}
export interface LocalBuildRequest {
  readonly key: LiveKey; readonly jobId: string; readonly kind: 'explicit' | 'idle';
  /** Sealed into the completion; a newer attempt fences this one out. */
  readonly fence: AttemptFence;
  readonly generation: number; readonly expectedReleaseId: string | null; readonly source: LocalSource;
}
/** One live projection: the base source plus the durable draft revision, under the current runtime fences. */
export interface LocalProjection {
  readonly key: LiveKey; readonly generation: number; readonly ownerId: string;
  readonly liveSessionId: string; readonly leaseEpoch: number; readonly routeEpoch: number; readonly revision: string;
  readonly source: LocalSource;
  readonly overlay: ReadonlyArray<{ path: string; text: string | null; mode: string }>;
  readonly invitation: { epoch: number; expiresAt: number | null };
}
export type LocalCompletionOutcome = { readonly state: 'published'; readonly receipt: LocalPublicationReceipt }
  /** The clean idle build succeeded, but policy or §5.3.1 eligibility keeps the served release. */
  | { readonly state: 'built'; readonly reason: string };
/** The only way back into the authority. */
export interface LocalCompletionPort {
  /** Every claim that the request fixed must be sealed back unchanged: a mismatch is refused without effect. */
  complete(completion: LocalCompletion, files: readonly CandidateFile[]): Promise<LocalCompletionOutcome>;
  /** Terminal executor failure of the current attempt; a fenced-out attempt, or one whose candidate is already sealed, is
   * refused without effect. */
  fail(input: { jobId: string; fence: AttemptFence; code: string; reason?: string }): Promise<void>;
}
export interface LocalExecutor {
  /** Anything but `true` is an explicit `builder_unavailable`; there is no fallback. */
  admits(): Promise<boolean>;
  /** Public completion keys by kid, and the exact provenance values currently admitted. */
  readonly keys: KeyResolver; readonly provenance: IsolateProvenancePolicy;
  /** Accepts the attempt and returns; the result arrives through the completion port. */
  start(request: LocalBuildRequest): Promise<void>;
  /** Absent: edits and sessions refuse `builder_unavailable`, builds stay possible. */
  readonly live?: {
    project(input: LocalProjection): Promise<{ ready: boolean; failure?: { code: string; reason: string } }>;
    /** Total: confirms the session is gone, including when it never started here. */
    stop(input: { key: LiveKey; generation: number; liveSessionId: string; leaseEpoch: number }): Promise<void>;
  };
}
/** Supplied by the VD-2.8/9 lot. Production composes none, so execution stays unavailable. */
export type LocalExecutionProvider = (ports: { readonly completion: LocalCompletionPort }) => LocalExecutor;
export type LocalExecutorPorts = Parameters<LocalExecutionProvider>[0];
