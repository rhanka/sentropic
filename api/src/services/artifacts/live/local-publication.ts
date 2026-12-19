import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { ArtifactOperationError, automaticPublicationDelegated, createPostgresLiveStore, type GitBuildJobRequest, type GitBuildPort,
  type GitCodeRightsPort, type GitPort, type GitPortTarget, type GitRepositoryRegistry } from '@sentropic/artifacts';
import { createPostgresGitReleaseIndexStore } from '@sentropic/artifacts/adapters/postgres';
import { candidateDigest, completionRecheck, LiveHostError, type AttemptFence, type CandidateFile, type KeyResolver, type RecheckRefusal,
  type SigningKey } from '@sentropic/artifacts/live-host';
import { validateBuildOutput } from '@sentropic/artifacts/server/build-contract';
import type { FinalizeResult, FinalizeTxClient } from '@sentropic/artifacts/server/commit-contract';
import { validateFileBytes } from '@sentropic/artifacts/server/mime';
import type { GuardedPublicationService, GuardedPublishInput, PublicationBlobStore } from '@sentropic/artifacts/server/publication';
import { admitLocalCandidate, automaticPublicationEligible, closePendingBuild, createLivePublicationParticipant, initialUnpublishedBranch,
  publicationRefusal, recheckRefusalOf, verifyLocalCompletion, verifyStoredReceipt, type LocalCompletion,
  type LocalCompletionClaims, type LocalPublicationReceipt, type PublicationBinding, type PublicationObservation,
  type StoredPublicationReceipt } from '@sentropic/artifacts/server/publication-live';
import { artifactReadClient, type createArtifactAuthorization } from '../authorization';
import { admitLocalAttempt, assertJobClaims, attemptLost, holdsSeal, LOCAL_ATTEMPTS_MAX, localJobId, localJobOpen, localRecheckView, sameFence,
  type LocalBuildJob, type SealHolder } from './build-jobs';
import { readLocalBinding } from './forge-binding';
import type { LocalBuildStore } from './postgres';
import type { LocalCompletionOutcome, LocalCompletionPort, LocalExecutor, LocalSource } from './ports';
import type { LiveKey } from './records';

export type LocalAuthorization = ReturnType<typeof createArtifactAuthorization>;
export interface LocalPublicationDeps {
  readonly pool: Pool; /** Where live-locked transactions connect (`lockedUnitPool`). */ readonly units: Pool;
  readonly store: LocalBuildStore; readonly blobs: PublicationBlobStore;
  /** Reads under the binding owner's current code right; never called inside a transaction. */
  readonly git: GitPort;
  executor(): LocalExecutor | undefined;
  source(target: GitPortTarget, commitSha: string, treeSha: string): LocalSource;
  /** Current workspace and credential authority of a principal without a live request; refuses an unknown scope. A caller
   * inside a transaction supplies its client. */
  authority(storageScopeId: string, principalId: string, client?: FinalizeTxClient): Promise<LocalAuthorization>;
  /** The host's existing guarded publication service, on its existing commit coordinator. */
  publisher(authorization: LocalAuthorization, key: LiveKey): GuardedPublicationService;
  readonly codeRights: GitCodeRightsPort; readonly registry: GitRepositoryRegistry;
  receiptKey(): SigningKey; readonly receiptKeys: KeyResolver; readonly archiveReceiptKeys: KeyResolver;
  paused(): boolean; now(): number; id(): string; readonly attemptTtlMs: number;
}
export type DispatchOutcome = 'started' | 'unavailable' | 'waiting' | 'closed';
export interface RecoveredBuild { readonly jobId: string; readonly outcome: DispatchOutcome | LocalCompletionOutcome['state'] | 'failed' }

const OBSERVATIONS_MAX = 3;
const CODE = /^[a-z0-9_]{1,64}$/;
const detail = (text: string | undefined) => text === undefined || /^[\x20-\x7e]{1,200}$/.test(text) ? text : 'unreadable_reason';
/** Refusals that no later attempt of the same job can lift: its commit, release CAS and owner are pinned. */
const TERMINAL = new Set(['access_denied', 'git_sha_not_on_branch', 'git_branch_missing', 'git_diverged', 'pointer_conflict', 'limit_exceeded',
  'verification_failed', 'dist_over_limits']);
const STALE = new Set(['scope_mismatch', 'generation_mismatch', 'job_not_pending', 'attempt_fenced']);
export const localTarget = (binding: { storageScopeId: string; repoId: string; branch: string; subPath: string }, principalId: string): GitPortTarget => ({
  storageScopeId: binding.storageScopeId, repoId: binding.repoId, branch: binding.branch, subPath: binding.subPath, principalId, outputDir: 'dist' });

/** The typed refusal behind a failed finalization; anything untyped stays retriable and never closes a job. */
function refusalIn(failure: Extract<FinalizeResult, { ok: false }>['failure']): ArtifactOperationError {
  for (let at: unknown = failure.cause, depth = 0; at && depth < 8; at = (at as { cause?: unknown }).cause, depth++) {
    if (at instanceof ArtifactOperationError) return at;
  }
  if (failure.category === 'unauthorized_at_commit') return publicationRefusal('policy_refused');
  return new ArtifactOperationError(failure.variant === 'quota_exhausted' ? 'limit_exceeded' : 'provider_unavailable', { cause: failure.cause });
}

/**
 * Fenced completion and crash recovery of local builds. Order of one publication: signature and provenance, early
 * recheck, forge observation, durable seal, blobs (outside SQL), then the single finalization transaction. A crash at
 * any point leaves either nothing, a sealed completion to finalize again, or the committed receipt.
 */
export function createLocalPublication(deps: LocalPublicationDeps) {
  const { store, git } = deps;
  const releaseIndex = createPostgresGitReleaseIndexStore(deps.pool);
  const drafts = createPostgresLiveStore(deps.units);
  const key = (job: LiveKey): LiveKey => ({ storageScopeId: job.storageScopeId, artifactId: job.artifactId });
  const target = (job: LocalBuildJob) => localTarget(job, job.ownerId);
  async function available(): Promise<LocalExecutor | undefined> {
    const executor = deps.executor();
    return executor && await executor.admits().then(value => value === true, () => false) ? executor : undefined;
  }

  const policy = (job: LocalBuildJob, authorization: LocalAuthorization) => async (client: FinalizeTxClient, binding: PublicationBinding) => {
    const member = await authorization.currentOn(client);
    const code = await deps.codeRights.canReadCode({ storageScopeId: job.storageScopeId, repoId: binding.repoId, actorId: job.ownerId })
      .then(value => value === true, () => false);
    const repository = await deps.registry.get(job.storageScopeId, binding.repoId);
    const ownerAuthorized = binding.ownerId === job.ownerId && member.writable && code && repository?.canWrite === true;
    return { ownerAuthorized, automaticAuthorized: ownerAuthorized
      && automaticPublicationDelegated(repository, { branch: binding.branch, channel: binding.channel, principalId: job.ownerId }) };
  };
  async function observe(job: LocalBuildJob): Promise<PublicationObservation> {
    const at = target(job);
    const identity = { ...key(job), bindingGeneration: job.generation };
    const previousHeadSha = await drafts.transaction(identity, async tx => tx.record?.latestVerifiedHeadSha ?? null);
    const headSha = await git.resolveRef(at, job.branch);
    const head = await git.inspectCommit(at, headSha);
    return { headSha, headTreeSha: head.treeSha, previousHeadSha,
      commitReachable: headSha === job.commitSha || await git.isAncestor(at, job.commitSha, headSha),
      fastForward: previousHeadSha === null || previousHeadSha === headSha || await git.isAncestor(at, previousHeadSha, headSha) };
  }
  /** The same §8.3 order as the publication unit, on current rows: a refused completion writes no blob and no row. */
  async function precheck(job: LocalBuildJob, claims: LocalCompletionClaims): Promise<void> {
    const client = artifactReadClient(deps.pool);
    const binding = await readLocalBinding(client, job);
    if (!binding) throw publicationRefusal('scope_mismatch');
    const authorization = await deps.authority(job.storageScopeId, job.ownerId);
    const current = await policy(job, { ...authorization, currentOn: () => authorization.current() })(client, binding);
    const refusal = completionRecheck(localRecheckView(binding, job, { paused: deps.paused(), headReachable: true,
      policy: { ...current, automaticEligible: true } }), claims);
    if (refusal) throw publicationRefusal(refusal);
  }

  /** Ends the current attempt of a job. Everything is read again under the lock: a refusal means that another transition came
   * first, and leaves the job untouched. A sealed candidate is ended only by its own completion or by the owner of its
   * preparation; `superseded` ends any of them, because its binding no longer names the job. */
  async function close(job: LocalBuildJob, fence: AttemptFence | null, next: Pick<LocalBuildJob, 'state' | 'code' | 'reason'>,
    by: SealHolder | 'superseded'): Promise<RecheckRefusal | null> {
    return store.transaction(key(job), async client => {
      const pending = job.kind === 'explicit' ? await readLocalBinding(client, job) : undefined;
      const current = await store.job(client, job.jobId);
      if (!current || !localJobOpen(current)) return 'job_not_pending';
      if (!sameFence(current.fence, fence)) return 'attempt_fenced';
      if (by !== 'superseded' && !holdsSeal(current, by)) return 'job_not_pending';
      if (pending?.pendingJobId === job.jobId) await closePendingBuild(client, { ...key(job), jobId: job.jobId, state: 'build_failed',
        detail: next.reason ? `${next.code}:${next.reason}` : next.code ?? null, actorId: job.ownerId, invocationId: deps.id(), now: deps.now() });
      const { sealed: _sealed, ...rest } = current;
      await store.save(client, { ...rest, ...next });
      return null;
    });
  }
  /** The ledger row of one release, verified under its own keys, in its scope and against its index row. No receipt leaves
   * this module any other way. */
  async function ledgerReceipt(storageScopeId: string, releaseId: string): Promise<StoredPublicationReceipt | undefined> {
    const index = await releaseIndex.get(storageScopeId, releaseId);
    if (!index) return undefined;
    const stored = await store.receipt(storageScopeId, index.receiptId);
    if (!stored) throw new LiveHostError('receipt_invalid');
    verifyStoredReceipt(stored, { ...index, storageScopeId }, { local: deps.receiptKeys, archive: deps.archiveReceiptKeys });
    return stored;
  }
  async function settled(job: LocalBuildJob, claims: LocalCompletionClaims): Promise<LocalPublicationReceipt | undefined> {
    const current = await store.read(job.jobId);
    if (current?.state !== 'published') return undefined;
    const stored = current.releaseId === undefined ? undefined : await ledgerReceipt(job.storageScopeId, current.releaseId);
    if (stored?.origin !== 'local' || stored.receipt.jobId !== job.jobId || stored.receipt.receiptId !== current.receiptId) {
      throw new LiveHostError('receipt_invalid');
    }
    if (stored.receipt.nonce !== claims.nonce) throw new LiveHostError('handoff_replayed');
    return stored.receipt;
  }
  /** The claims already match the job, so a refusal is about the current state, never about a mismatched completion. */
  async function refuse(job: LocalBuildJob, claims: LocalCompletionClaims, error: unknown): Promise<LocalCompletionOutcome> {
    if (!(error instanceof ArtifactOperationError)) throw error;
    // A concurrent resend of this same completion may have committed it meanwhile: its receipt is the answer.
    const committed = await settled(job, claims);
    if (committed) return { state: 'published', receipt: committed };
    const reason = recheckRefusalOf(error);
    const fence = { runId: claims.runId, attempt: claims.attempt };
    const by = { nonce: claims.nonce };
    if (reason && STALE.has(reason)) {
      // A wake, a commit race or an explicit publish took over: the idle attempt is over, whoever fenced it.
      if (job.kind === 'idle') await close(job, fence, { state: 'cancelled', code: reason }, by);
      throw error;
    }
    const blocked = TERMINAL.has(error.kind) || error.kind === 'git_binding_paused';
    if (job.kind === 'idle' && blocked) {
      const late = await close(job, fence, { state: 'built', code: reason ?? error.kind }, by);
      if (late) throw publicationRefusal(late);
      return { state: 'built', reason: reason ?? error.kind };
    }
    // A pause is lifted by its operator: the sealed completion waits for `recover` with the same checks.
    if (TERMINAL.has(error.kind)) await close(job, fence, { state: 'build_failed', code: reason ?? error.kind }, by);
    throw error;
  }

  /* Preparation of a sealed candidate. Its owner stages the blobs outside SQL, so their absence means nothing while the
   * ownership is live. An owner that fails gives it back at once; one that died loses it after one attempt lifetime, and then
   * a single recovery pass takes it over under the lock. The last preparer owns it: candidate and release are the same. */
  const preparation = (owner: string) => ({ owner, expiresAt: deps.now() + deps.attemptTtlMs });
  async function takeOver(job: LocalBuildJob, owner: string): Promise<boolean> {
    return store.transaction(key(job), async client => {
      const current = await store.job(client, job.jobId);
      if (!current?.sealed || !localJobOpen(current) || !sameFence(current.fence, job.fence)
        || (current.sealed.preparation && deps.now() < current.sealed.preparation.expiresAt)) return false;
      await store.save(client, { ...current, sealed: { ...current.sealed, preparation: preparation(owner) } });
      return true;
    });
  }
  async function owned<T>(job: LocalBuildJob, owner: string, work: () => Promise<T>): Promise<T> {
    try { return await work(); } finally {
      // Without this release the ownership only expires later, so its failure never hides the outcome.
      await store.transaction(key(job), async client => {
        const current = await store.job(client, job.jobId);
        if (current?.sealed?.preparation?.owner !== owner) return;
        const { preparation: _ended, ...sealed } = current.sealed;
        await store.save(client, { ...current, sealed });
      }).catch(() => undefined);
    }
  }

  async function finalize(job: LocalBuildJob, claims: LocalCompletionClaims, files: GuardedPublishInput['files']): Promise<LocalCompletionOutcome> {
    for (let tries = 1; ; tries++) {
      let failure: Extract<FinalizeResult, { ok: false }>['failure'];
      try {
        const observation = await observe(job);
        const authorization = await deps.authority(job.storageScopeId, job.ownerId);
        const invocationId = deps.id();
        const participant = createLivePublicationParticipant({ claims, observation, actorId: job.ownerId, invocationId,
          receiptKey: deps.receiptKey(), paused: deps.paused, now: deps.now, policy: policy(job, authorization), ledger: {
            async lockJob(client) {
              const current = await store.job(client, job.jobId);
              return current && { jobId: current.jobId, state: current.state, kind: current.kind, bindingGeneration: current.generation,
                commitSha: current.commitSha, expectedCurrentReleaseId: current.expectedReleaseId, fence: current.fence, leaseEpoch: current.leaseEpoch };
            },
            async publish(client, receipt) {
              const { sealed: _sealed, ...current } = (await store.job(client, job.jobId))!;
              await store.saveReceipt(client, { origin: 'local', receipt });
              await store.save(client, { ...current, state: 'published', receiptId: receipt.receiptId, releaseId: receipt.releaseId });
            },
          } });
        const outcome = await deps.publisher(authorization, key(job)).publishFinalized({ ...key(job), ownerId: job.ownerId, actorId: job.ownerId,
          profile: {}, files, participant, invocationId, expectedCurrentReleaseId: job.expectedReleaseId,
          policyRevision: (await authorization.current()).revision, authorizeCommit: authorization.guard,
          identity: { internalKey: localJobId(['publish', job.jobId]), commandHash: claims.nonce,
            codecVersion: 'artifacts-command/v1' } as GuardedPublishInput['identity'] });
        if (outcome.ok) {
          const receipt = outcome.replayed ? await settled(job, claims) : participant.receipt();
          if (!receipt) throw new LiveHostError('receipt_invalid');
          return { state: 'published', receipt };
        }
        failure = outcome.failure;
      } catch (error) { return refuse(job, claims, error); }
      if (failure.commitState === 'unknown') {
        // The acknowledgement was lost, not necessarily the commit: the ledger decides, and `recover` asks again.
        const receipt = await settled(job, claims).catch(() => undefined);
        if (receipt) return { state: 'published', receipt };
        throw new ArtifactOperationError('provider_unavailable', { cause: failure.cause });
      }
      const refusal = refusalIn(failure);
      // The verified head moved between the observation and the locks: observe again.
      if (refusal.details.publicDetails?.reason === 'transition_busy' && tries < OBSERVATIONS_MAX) continue;
      return refuse(job, claims, refusal);
    }
  }
  /** §5.3.1 before any blob write. The publication unit decides again under its locks. */
  async function idleVerdict(job: LocalBuildJob): Promise<string | null> {
    const client = artifactReadClient(deps.pool);
    const binding = await readLocalBinding(client, job);
    const record = await drafts.transaction({ ...key(job), bindingGeneration: job.generation }, async tx => tx.record);
    return binding && record && automaticPublicationEligible(record, { commitSha: job.commitSha, servedCommitSha: binding.releaseCommitSha,
      initial: await initialUnpublishedBranch(client, job.storageScopeId, job.artifactId) }) ? null : 'nothing_new';
  }

  const completion: LocalCompletionPort = {
    async complete(sealed: LocalCompletion, candidate: readonly CandidateFile[]) {
      const executor = deps.executor();
      if (!executor) throw new ArtifactOperationError('builder_unavailable');
      const jobId = (sealed as LocalCompletion | undefined)?.claims?.jobId;
      const job = typeof jobId === 'string' ? await store.read(jobId) : undefined;
      if (!job) throw publicationRefusal('job_not_pending');
      const claims = verifyLocalCompletion(sealed, { scopeId: job.storageScopeId, keys: executor.keys, provenance: executor.provenance });
      assertJobClaims(job, claims);
      // A resend of the committed completion reads its receipt; any other completion of a published job is a replay.
      const committed = await settled(job, claims);
      if (committed) return { state: 'published', receipt: committed };
      admitLocalCandidate(claims, candidate, deps.now());
      const bytes = new Map(candidate.map(file => [file.path, new Uint8Array(file.bytes)]));
      const files = validateBuildOutput(candidate.map(file => ({ path: file.path, kind: 'file' as const, bytes: file.bytes.byteLength })))
        .map(file => ({ path: file.path, mimeType: file.mimeType, bytes: bytes.get(file.path)! }));
      for (const file of files) validateFileBytes(file.mimeType, file.bytes);
      const fence = { runId: claims.runId, attempt: claims.attempt };
      const owner = deps.id();
      try {
        await precheck(job, claims);
        const verdict = job.kind === 'idle' ? await idleVerdict(job) : null;
        if (verdict) {
          const late = await close(job, fence, { state: 'built', code: verdict }, { nonce: claims.nonce });
          if (late) throw publicationRefusal(late);
          return { state: 'built', reason: verdict };
        }
        await store.transaction(key(job), async client => {
          const current = await store.job(client, job.jobId);
          if (!current || !localJobOpen(current)) throw publicationRefusal('job_not_pending');
          if (!sameFence(current.fence, fence)) throw publicationRefusal('attempt_fenced');
          // One attempt has one result: the first sealed candidate wins, even before its release commits.
          if (!holdsSeal(current, { nonce: claims.nonce })) throw new LiveHostError('handoff_replayed');
          const result = current.sealed ?? { completion: sealed, files: files.map(file => ({ path: file.path,
            mimeType: file.mimeType, digest: createHash('sha256').update(file.bytes).digest('hex') })) };
          await store.save(client, { ...current, sealed: { ...result, preparation: preparation(owner) } });
        });
      } catch (error) { return refuse(job, claims, error); }
      return owned(job, owner, () => finalize(job, claims, files));
    },
    async fail({ jobId, fence, code, reason }) {
      const job = await store.read(jobId);
      if (!job) throw publicationRefusal('job_not_pending');
      if (!CODE.test(code)) throw new ArtifactOperationError('invalid_request');
      // A failure report holds no seal: the candidate of a completion that sealed first is never discarded by it.
      const refusal = await close(job, fence, { state: 'build_failed', code, ...(reason === undefined ? {} : { reason: detail(reason) }) }, {});
      if (refusal) throw publicationRefusal(refusal);
    },
  };

  /** Admits one new attempt and hands it to the executor; nothing is started while another attempt is live. A sealed
   * candidate is replaced only by the `owner` of its preparation. */
  async function dispatch(jobId: string, owner?: string): Promise<DispatchOutcome> {
    const job = await store.read(jobId);
    if (!job || !localJobOpen(job)) return 'closed';
    const by: SealHolder = owner === undefined ? {} : { owner };
    const executor = await available();
    if (!executor) return 'unavailable';
    let treeSha: string;
    try { ({ treeSha } = await git.inspectCommit(target(job), job.commitSha)); } catch (error) {
      // A revoked owner or a vanished commit never becomes buildable again; a forge outage does.
      if (!(error instanceof ArtifactOperationError) || !TERMINAL.has(error.kind)) throw error;
      return await close(job, job.fence, { state: 'build_failed', code: error.kind }, by) ? 'waiting' : 'closed';
    }
    const admitted = await store.transaction(key(job), async client => {
      const current = await store.job(client, jobId);
      if (!current || !localJobOpen(current)) return 'closed' as const;
      if (!holdsSeal(current, by)) return 'waiting' as const;
      if (!current.sealed && current.fence && !attemptLost(current, deps.now(), deps.attemptTtlMs)) return 'waiting' as const;
      const binding = await readLocalBinding(client, job);
      // An idle job is durable before its session stops; it starts only once the runtime is confirmed gone.
      if (job.kind === 'idle' && binding?.lease?.leaseEpoch === job.leaseEpoch && binding?.lease?.phase !== 'DORMANT') return 'waiting' as const;
      const next = admitLocalAttempt(binding, current, { runId: deps.id(), treeSha, now: deps.now() });
      if (!next) { await store.save(client, { ...current, state: 'cancelled', code: 'superseded' }); return 'closed' as const; }
      await store.save(client, next);
      return next;
    });
    if (typeof admitted === 'string') return admitted;
    try {
      await executor.start({ key: key(admitted), jobId, kind: admitted.kind, fence: { ...admitted.fence! }, generation: admitted.generation,
        expectedReleaseId: admitted.expectedReleaseId, source: deps.source(target(admitted), admitted.commitSha, treeSha) });
      return 'started';
    } catch {
      // The attempt is known lost; a completion it still manages to seal stays valid until a newer attempt fences it.
      await store.transaction(key(admitted), async client => {
        const current = await store.job(client, jobId);
        if (current && localJobOpen(current) && sameFence(current.fence, admitted.fence) && !current.sealed) {
          await store.save(client, { ...current, attemptStartedAt: null, code: 'start_failed' });
        }
      });
      return 'unavailable';
    }
  }
  /** The exact sealed candidate read back from the blob store, or undefined when preparation never finished. */
  async function sealedFiles(sealed: NonNullable<LocalBuildJob['sealed']>, storageScopeId: string): Promise<GuardedPublishInput['files'] | undefined> {
    const files: GuardedPublishInput['files'] = [];
    for (const file of sealed.files) {
      const bytes = await deps.blobs.getBlob(`artifacts/${storageScopeId}/blobs/sha256/${file.digest}`);
      if (!bytes) return undefined;
      files.push({ path: file.path, mimeType: file.mimeType, bytes: new Uint8Array(bytes) });
    }
    return candidateDigest(files) === sealed.completion.claims.candidateDigest ? files : undefined;
  }
  /** Replaces a lost attempt, or ends the job after the last one. `job` may be stale: every decision is taken again under the lock. */
  async function retry(job: LocalBuildJob, owner?: string): Promise<RecoveredBuild['outcome']> {
    const by: SealHolder = owner === undefined ? {} : { owner };
    if ((job.fence?.attempt ?? 0) >= LOCAL_ATTEMPTS_MAX) {
      return await close(job, job.fence, { state: 'build_failed', code: 'attempts_exhausted' }, by) ? 'waiting' : 'failed';
    }
    const outcome = await dispatch(job.jobId, owner);
    if (outcome === 'unavailable' && deps.now() - job.createdAt >= LOCAL_ATTEMPTS_MAX * deps.attemptTtlMs) {
      // A pending job refuses every edit: an executor that stays away ends it instead of holding the binding.
      const current = await store.read(job.jobId);
      if (current && attemptLost(current, deps.now(), deps.attemptTtlMs)
        && !await close(current, current.fence, { state: 'build_failed', code: 'executor_unavailable' }, by)) return 'failed';
    }
    return outcome;
  }
  async function recoverOne(job: LocalBuildJob): Promise<RecoveredBuild['outcome']> {
    const binding = await readLocalBinding(artifactReadClient(deps.pool), job);
    if (job.kind === 'explicit' && (binding?.generation !== job.generation || binding.pendingJobId !== job.jobId)) {
      // The job row precedes the binding write of git_publish; only an old orphan is abandoned.
      if (!job.fence && binding?.generation === job.generation && deps.now() - job.createdAt < deps.attemptTtlMs) return 'waiting';
      await close(job, job.fence, { state: 'cancelled', code: 'superseded' }, 'superseded');
      return 'closed';
    }
    const { sealed } = job;
    if (!sealed) return job.fence && !attemptLost(job, deps.now(), deps.attemptTtlMs) ? 'waiting' : retry(job);
    const owner = deps.id();
    if (!await takeOver(job, owner)) return 'waiting';
    return owned(job, owner, async () => {
      const files = await sealedFiles(sealed, job.storageScopeId);
      if (files) {
        // Only a composed executor can vouch for the candidate. Until it is back the durable result waits: it needs no other build.
        const executor = deps.executor();
        if (!executor) return 'unavailable';
        if (vouched(sealed.completion, job.storageScopeId, executor)) return (await finalize(job, sealed.completion.claims, files)).state;
      }
      return retry(job, owner);
    });
  }
  /** The candidate was admitted in time; the current signer and provenance policy must still accept it. */
  function vouched(completed: LocalCompletion, scopeId: string, { keys, provenance }: LocalExecutor): boolean {
    try { verifyLocalCompletion(completed, { scopeId, keys, provenance }); return true; } catch (error) {
      if (error instanceof LiveHostError) return false;
      throw error;
    }
  }

  const build: GitBuildPort = {
    admits: async executor => executor === 'sandbox' && await available() !== undefined,
    async request(request: GitBuildJobRequest) {
      const at = { storageScopeId: request.storageScopeId, artifactId: request.artifactId };
      const jobId = localJobId([request.storageScopeId, request.requestedBy, request.idempotencyKey]);
      const requestHash = localJobId([request.artifactId, request.repoId, request.branch, request.subPath, request.commitSha,
        request.expectedCurrentReleaseId]);
      return store.transaction(at, async client => {
        const prior = await store.job(client, jobId);
        if (prior && prior.requestHash !== requestHash) throw new ArtifactOperationError('command_conflict');
        // A cancelled job was never published and no longer owns a binding; its fence stays monotonic.
        if (prior && prior.state !== 'cancelled') return { jobId, state: prior.state === 'built' ? 'published' as const : prior.state };
        await store.save(client, { ...at, jobId, kind: 'explicit', state: 'build_pending', requestHash, ownerId: request.requestedBy,
          generation: request.bindingGeneration, repoId: request.repoId, branch: request.branch, subPath: request.subPath,
          commitSha: request.commitSha, treeSha: null, expectedReleaseId: request.expectedCurrentReleaseId, leaseEpoch: null,
          fence: prior?.fence ?? null, attemptStartedAt: null, createdAt: deps.now() });
        return { jobId, state: 'build_pending' as const };
      });
    },
  };
  return {
    build, completion, dispatch, available,
    /** One bounded recovery pass after a restart or on a host timer. A failed item never hides the others, and the next pass
     * continues after this one: jobs that cannot settle never keep the later ones from being reached. */
    async recover(limit?: number): Promise<RecoveredBuild[]> {
      const done: RecoveredBuild[] = [];
      for (const job of await store.open(limit)) {
        const outcome = await recoverOne(job).catch((): RecoveredBuild['outcome'] => 'failed');
        done.push({ jobId: job.jobId, outcome });
      }
      return done;
    },
    /** Verified ledger row of one release, whatever its origin; undefined for a release that git.live did not publish. */
    receipt: ledgerReceipt,
    async status(storageScopeId: string, jobId: string) {
      const job = await store.read(jobId);
      return job?.storageScopeId === storageScopeId ? { jobId, kind: job.kind, state: job.state, attempt: job.fence?.attempt ?? 0,
        commitSha: job.commitSha, releaseId: job.releaseId ?? null, code: job.code ?? null, reason: job.reason ?? null } : undefined;
    },
  };
}
export type LocalPublication = ReturnType<typeof createLocalPublication>;
