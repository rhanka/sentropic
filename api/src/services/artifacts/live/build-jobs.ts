import { createHash } from 'node:crypto';
import { LiveHostError, resolvePendingJob, type AttemptFence, type Handoff, type HandoffReceipt, type HostRecheckView } from '@sentropic/artifacts/live-host';
import { publicationRefusal, type LocalCompletion, type LocalCompletionClaims } from '@sentropic/artifacts/server/publication-live';
import { LiveError, type LiveKey } from './records';
import { unconfigured, type ForgeBinding, type ForgeBindings, type LocalBinding } from './forge-binding';
import type { HandoffOutcomes } from './handoff-publication';
import { INSTALL_CEILING_MS_DEFAULT, PHASE_DEADLINE_MS } from './deadline';

/** Bounded phases of one build-only run: the install runs under the progress watchdog ceiling, the others under
 * PHASE_DEADLINE_MS (withinPhase or its recipe timeout). */
export const BUILD_ONLY_PHASES = ['install', 'prepare', 'build', 'verify'] as const;
/** A run older than two heavy-gate waits plus two bounded build passes is presumed dead and can be re-admitted.
 * The factor two covers the one transport retry on a fresh pod: a legitimate retry doubles the bounded duration.
 * There is no pod lifetime to derive it from (A-LIVE Amendment 1). */
export const runStaleMs = (heavyWaitMs: number, installCeilingMs: number = INSTALL_CEILING_MS_DEFAULT) =>
  2 * (heavyWaitMs + installCeilingMs + (BUILD_ONLY_PHASES.length - 1) * PHASE_DEADLINE_MS);
/** Builder-side job ledger of the host build API. One run token per admission; only the current run may fail it. */
export interface BuildJobRecord {
  storageScopeId: string; artifactId: string; jobId: string; state: 'accepted' | 'published' | 'failed';
  token: string; admittedAt: number; binding?: ForgeBinding; code?: string; reason?: string; handoff?: Handoff; receipt?: HandoffReceipt;
}
export interface RecordStore {
  read(id: string): Promise<BuildJobRecord | undefined>;
  /** Serialized read-modify-write of one record (row lock in Postgres). */
  update<T>(id: string, change: (current: BuildJobRecord | undefined) => { next?: BuildJobRecord; result: T }): Promise<T>;
}
export const buildJobId = (key: LiveKey, jobId: string) => JSON.stringify([key.storageScopeId, key.artifactId, jobId]);

export function createBuildJobs(store: RecordStore, now: () => number, token: () => string, staleMs: number) {
  const owned = (key: LiveKey, record: BuildJobRecord | undefined) =>
    record && record.storageScopeId === key.storageScopeId && record.artifactId === key.artifactId ? record : undefined;
  return {
    read: async (key: LiveKey, jobId: string) => owned(key, await store.read(buildJobId(key, jobId))),
    /** `run` is true only for a new run: first admission, after a failure, or after a stale run. The validated git
     * binding is stored with the job (R1), immutable: another value for the same job is 409 `binding_conflict`. */
    admit: (key: LiveKey, jobId: string, binding: ForgeBinding) => store.update(buildJobId(key, jobId), current => {
      const record = owned(key, current);
      if (record?.binding && !sameBinding(record.binding, binding)) throw new LiveError('binding_conflict');
      if (record && (record.state === 'published' || (record.state === 'accepted' && now() - record.admittedAt < staleMs))) {
        return { result: { record, run: false } };
      }
      const next: BuildJobRecord = { ...key, jobId, state: 'accepted', token: token(), admittedAt: now(), binding: { ...binding },
        ...(record?.handoff ? { handoff: record.handoff } : {}) };
      return { next, result: { record: next, run: true } };
    }),
    fail: (key: LiveKey, jobId: string, runToken: string, code: string, reason?: string) =>
      store.update(buildJobId(key, jobId), current => {
        const record = owned(key, current);
        if (!record || record.token !== runToken || record.state !== 'accepted') return { result: undefined };
        return { next: { ...record, state: 'failed', code, ...(reason ? { reason } : {}) }, result: undefined };
      }),
    /** HandoffOutcomes: the signed handoff is durable before it is sent, so a recovery resends the same one. */
    intend: (key: LiveKey, handoff: Handoff) => store.update(buildJobId(key, handoff.claims.jobId), current => {
      const record = owned(key, current);
      return { next: record && !record.receipt ? { ...record, handoff } : record, result: undefined };
    }),
    /** HandoffOutcomes: the first verified receipt wins; a later one returns it. */
    record: (key: LiveKey, receipt: HandoffReceipt) => store.update(buildJobId(key, receipt.jobId), current => {
      const record = owned(key, current);
      if (record?.receipt) return { result: record.receipt };
      const base: BuildJobRecord = record ?? { ...key, jobId: receipt.jobId, state: 'accepted', token: '', admittedAt: now() };
      const { code: _code, reason: _reason, ...rest } = base;
      return { next: { ...rest, state: 'published', receipt }, result: receipt };
    }),
  } satisfies HandoffOutcomes & Record<string, unknown>;
}
export type BuildJobs = ReturnType<typeof createBuildJobs>;
const sameBinding = (a: ForgeBinding, b: ForgeBinding) => a.repoId === b.repoId && a.branch === b.branch && a.subPath === b.subPath;
/** `LivePorts.jobBinding` (R1): records the binding stored with the admitted job at the HostJob generation, under the
 * per-generation immutability rule; a job without one refuses `forge_unconfigured`. */
export const jobForgeBinding = (jobs: Pick<BuildJobs, 'read'>, bindings: Pick<ForgeBindings, 'admit'>) =>
  async (key: LiveKey, jobId: string, generation: number): Promise<void> => {
    const binding = (await jobs.read(key, jobId))?.binding;
    return binding ? bindings.admit(key, generation, binding) : unconfigured();
  };

/* CMF-3R — local build jobs. Same attempt and completion fencing, with no worker, queue or pod behind it: the binding or
 * the idle lease admits an attempt, a monotonic fence names it, and one sealed completion ends it. Every transition runs
 * under the artifact's live lock (`LocalBuildStore.transaction`), on the same rows the publication unit locks. */

/** `built`: a clean idle build whose release was not publishable (§5.3.1, paused, or automatic policy off). */
export type LocalBuildState = 'build_pending' | 'building' | 'published' | 'built' | 'build_failed' | 'cancelled';
export interface SealedFile { path: string; mimeType: string; digest: string }
/** Who prepares the blobs of a sealed candidate. Until it ends or expires, a missing blob proves nothing about the attempt. */
export interface Preparation { owner: string; expiresAt: number }
export interface LocalBuildJob extends LiveKey, ForgeBinding {
  jobId: string; kind: 'explicit' | 'idle'; state: LocalBuildState; requestHash: string; ownerId: string;
  generation: number; commitSha: string; treeSha: string | null; expectedReleaseId: string | null;
  /** Idle only: the runtime lease this build may publish under; any later wake takes a newer one. */
  leaseEpoch: number | null;
  fence: AttemptFence | null;
  /** Null with a fence: the attempt is known lost and may be replaced at once. */
  attemptStartedAt: number | null; createdAt: number;
  /** Durable before any blob write, so a restart finalizes the same candidate instead of building another one. */
  sealed?: { completion: LocalCompletion; files: SealedFile[];
    /** Absent once the preparation ended without a publication: a recovery pass may take it over at once. */
    preparation?: Preparation };
  receiptId?: string; releaseId?: string; code?: string; reason?: string;
}
/** An executor that keeps losing attempts ends as a typed failure instead of holding the binding. */
export const LOCAL_ATTEMPTS_MAX = 3;
export const localJobOpen = (job: Pick<LocalBuildJob, 'state'>) => job.state === 'build_pending' || job.state === 'building';
/** Deterministic and scope-qualified: the same command or the same idle lease always resolves to the same job. */
export const localJobId = (identity: readonly unknown[]) =>
  createHash('sha256').update(JSON.stringify(['git-live-build', ...identity])).digest('hex');
export const sameFence = (a: AttemptFence | null, b: AttemptFence | null) => a?.runId === b?.runId && a?.attempt === b?.attempt;
export const attemptLost = (job: LocalBuildJob, now: number, ttlMs: number) =>
  job.attemptStartedAt === null || now - job.attemptStartedAt >= ttlMs;

/** Every signed claim that the admitted job already fixes. A completion that differs says nothing about the job it names: it
 * is refused before any transition and before any receipt is read, so it can neither end that job nor borrow its receipt. */
export function assertJobClaims(job: LocalBuildJob, claims: LocalCompletionClaims): void {
  if (claims.scopeId !== job.storageScopeId || claims.artifactId !== job.artifactId) throw publicationRefusal('scope_mismatch');
  if (claims.generation !== job.generation) throw publicationRefusal('generation_mismatch');
  if (claims.jobId !== job.jobId || claims.commitSha !== job.commitSha) throw publicationRefusal('job_not_pending');
  if (claims.kind !== job.kind || (job.treeSha !== null && claims.treeSha !== job.treeSha)) throw new LiveHostError('handoff_evidence_missing');
  if (claims.expectedReleaseId !== job.expectedReleaseId) throw publicationRefusal('release_conflict');
  if (!sameFence(job.fence, { runId: claims.runId, attempt: claims.attempt })) throw publicationRefusal('attempt_fenced');
}
/** Who may end an attempt whose candidate is sealed: that candidate's own completion, or the pass that owns its preparation. */
export interface SealHolder { nonce?: string; owner?: string }
export const holdsSeal = ({ sealed }: Pick<LocalBuildJob, 'sealed'>, by: SealHolder) => sealed === undefined
  || (by.nonce !== undefined && sealed.completion.claims.nonce === by.nonce)
  || (by.owner !== undefined && sealed.preparation?.owner === by.owner);

/** The §8.3 view of one local job. An idle build is admitted by its DORMANT lease, not by a pending binding, so that it
 * never blocks an edit; the publication unit claims the binding for it under the same condition. */
export function localRecheckView(binding: LocalBinding | undefined, job: LocalBuildJob, facts: {
  paused: boolean; headReachable: boolean; policy: HostRecheckView['policy'] }): HostRecheckView {
  const claimed = job.kind === 'idle' && binding !== undefined && binding.lease?.phase === 'DORMANT'
    && binding.lease.leaseEpoch === job.leaseEpoch && binding.pendingJobId === null && ['attached', 'build_failed'].includes(binding.state);
  return { scopeId: job.storageScopeId, killSwitch: facts.paused, imageAllowlist: [], currentReleaseId: binding?.currentReleaseId ?? null,
    headReachable: facts.headReachable, policy: facts.policy,
    binding: { artifactId: job.artifactId, state: claimed ? 'build_pending' : binding?.state ?? 'detached', generation: binding?.generation ?? 0,
      executor: binding?.executor ?? '', autoPublish: binding?.autoPublish ?? false, ownerId: binding?.ownerId ?? '',
      pendingJobId: claimed ? job.jobId : binding?.pendingJobId ?? null,
      pendingCommitSha: claimed ? job.commitSha : binding?.pendingCommitSha ?? null },
    job: { jobId: job.jobId, state: job.state, bindingGeneration: job.generation, commitSha: job.commitSha,
      expectedCurrentReleaseId: job.expectedReleaseId, fence: job.fence } };
}
/** The next attempt of a job its binding still names, or null. A sealed completion belongs to the replaced attempt. */
export function admitLocalAttempt(binding: LocalBinding | undefined, job: LocalBuildJob, input: { runId: string; treeSha: string;
  now: number }): LocalBuildJob | null {
  const view = localRecheckView(binding, job, { paused: false, headReachable: true,
    policy: { ownerAuthorized: false, automaticAuthorized: false, automaticEligible: false } });
  const admitted = resolvePendingJob(view, job.jobId, { runId: input.runId, attempt: (job.fence?.attempt ?? 0) + 1 });
  if (!admitted || admitted.job.generation !== job.generation) return null;
  const { sealed: _sealed, code: _code, reason: _reason, ...rest } = job;
  return { ...rest, state: 'building', treeSha: input.treeSha, fence: admitted.fence, attemptStartedAt: input.now };
}
