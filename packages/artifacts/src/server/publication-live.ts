/**
 * CMF-3R — git.live participant of the guarded publication unit (A-LIVE v2 §5.3.1, §8.3-§8.4; Amendment 2 A2-3).
 *
 * An isolated executor seals one candidate into a signed, single-use completion. The host verifies it, prepares the
 * blobs outside any SQL transaction, then this participant joins the coordinator's finalization: on that one client it
 * locks the draft, the binding and the job, rechecks them, and writes the release index, the publication baseline, the
 * binding, the audit events and the signed receipt. It opens no connection and never commits: any failure rolls back the
 * release with everything else.
 */
import { createHash, randomUUID } from 'node:crypto';
import { candidateDigest, type CandidateFile } from '../live-host/candidate.js';
import { LiveHostError } from '../live-host/errors.js';
import { canonical, count, HANDOFF_LIFETIME_MS, RECEIPT_TAG, record as isRecord, signed, text, valid,
  type HandoffReceipt } from '../live-host/handoff.js';
import { assertSigner, liveKeyId, type KeyResolver, type SigningKey } from '../live-host/keys.js';
import { completionRecheck, type AttemptFence, type RecheckRefusal } from '../live-host/recheck.js';
import type { FinalizeTxClient } from './commit/types.js';
import { ArtifactOperationError } from './failures.js';
import { cleanLiveRecord } from './live-drafts.js';
import { liveLockKey, type LiveDraftRecord, type LiveIdentity } from './live-store.js';
import type { PublicationParticipant } from './publication.js';

/** Pinned inputs of an isolate build (AMD-ISO): never a builder image, Node or npm version. */
export interface IsolateProvenance {
  readonly profile: string;
  /** Every unit recipe key of the build, sha256 hex. */
  readonly recipeKeys: readonly string[];
  readonly mirrorManifestDigest: string;
  readonly compilerBundleDigest: string;
  readonly policyRevision: string;
  readonly descriptorDigest: string;
}
/** Exact values the host currently admits; an empty list admits nothing. */
export interface IsolateProvenancePolicy {
  readonly profiles: readonly string[];
  readonly mirrorManifestDigests: readonly string[];
  readonly compilerBundleDigests: readonly string[];
  readonly policyRevisions: readonly string[];
}
export interface LocalCompletionClaims {
  v: 1; kid: string; scopeId: string; artifactId: string; jobId: string; kind: 'explicit' | 'idle'; runId: string;
  attempt: number; generation: number; commitSha: string; treeSha: string; provenance: IsolateProvenance;
  candidateDigest: string; expectedReleaseId: string | null; nonce: string; sealedAt: number; expiresAt: number;
}
export type LocalCompletionInput = Omit<LocalCompletionClaims, 'v' | 'kid' | 'nonce' | 'sealedAt' | 'expiresAt'>;
export interface LocalCompletion { claims: LocalCompletionClaims; signature: string }
export interface LocalPublicationReceipt {
  v: 1; kid: string; receiptId: string; nonce: string; scopeId: string; artifactId: string; jobId: string; runId: string;
  attempt: number; generation: number; releaseId: string; commitSha: string; treeSha: string; manifestDigest: string;
  candidateDigest: string; provenance: IsolateProvenance;
  /** Branch head verified at the forge immediately before the transaction (A-LIVE §5.4). */
  observedHeadSha: string; publishedAt: string; signature: string;
}
/** One row of the receipt ledger: minted here, or imported read-only from the former application host. */
export type StoredPublicationReceipt = { origin: 'local'; receipt: LocalPublicationReceipt }
  | { origin: 'd0-immo-archive'; receipt: HandoffReceipt };

const COMPLETION_TAG = 'sentropic.sg4b.local-completion.v1\n';
const LOCAL_RECEIPT_TAG = 'sentropic.sg4b.local-receipt.v1\n';
const HEX = /^[0-9a-f]{64}$/;
const PROVENANCE_KEYS = 'compilerBundleDigest,descriptorDigest,mirrorManifestDigest,policyRevision,profile,recipeKeys';
const sha = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex');
/** Deterministic per attempt, candidate and job claim: a resend keeps its nonce and reads the committed receipt. */
const nonceOf = (c: LocalCompletionInput) => sha([c.scopeId, c.artifactId, c.jobId, c.kind, c.runId, c.attempt, c.generation,
  c.commitSha, c.treeSha, c.expectedReleaseId, c.candidateDigest, c.provenance]);

export function sealLocalCompletion(input: LocalCompletionInput, signer: SigningKey, now: number): LocalCompletion {
  assertSigner(signer);
  const claims: LocalCompletionClaims = { v: 1, kid: signer.kid, ...input, nonce: nonceOf(input), sealedAt: now,
    expiresAt: now + HANDOFF_LIFETIME_MS };
  return { claims, signature: signed(COMPLETION_TAG, claims, signer.key) };
}

function provenanceShape(value: unknown): value is IsolateProvenance {
  if (!isRecord(value) || Object.keys(value).sort().join() !== PROVENANCE_KEYS) return false;
  const keys = value.recipeKeys;
  return Array.isArray(keys) && keys.length > 0 && keys.length <= 1024 && keys.every(key => typeof key === 'string' && HEX.test(key))
    && new Set(keys).size === keys.length && text(value.profile) && text(value.policyRevision)
    && ['mirrorManifestDigest', 'compilerBundleDigest', 'descriptorDigest'].every(key => HEX.test(String(value[key])));
}
export const provenanceAdmitted = (p: IsolateProvenance, policy: IsolateProvenancePolicy): boolean =>
  policy.profiles.includes(p.profile) && policy.mirrorManifestDigests.includes(p.mirrorManifestDigest)
  && policy.compilerBundleDigests.includes(p.compilerBundleDigest) && policy.policyRevisions.includes(p.policyRevision);

/** Signature, closed shape, derived nonce and admitted provenance. The lifetime and the bytes are checked separately,
 * because the recovery of an already admitted completion needs only this part. */
export function verifyLocalCompletion(completion: LocalCompletion, options: { scopeId: string; keys: KeyResolver;
  provenance: IsolateProvenancePolicy }): LocalCompletionClaims {
  const claims = isRecord(completion) ? completion.claims : undefined;
  if (!isRecord(claims) || claims.v !== 1 || !liveKeyId(claims.kid)
    || !valid(COMPLETION_TAG, claims, completion.signature, options.keys(claims.kid))) throw new LiveHostError('handoff_unauthenticated');
  if (!(['scopeId', 'artifactId', 'jobId', 'runId', 'commitSha', 'treeSha'] as const).every(field => text(claims[field]))
    || !HEX.test(claims.candidateDigest) || !count(claims.attempt) || !count(claims.generation)
    || !['explicit', 'idle'].includes(claims.kind) || !(claims.expectedReleaseId === null || text(claims.expectedReleaseId))
    || !Number.isSafeInteger(claims.sealedAt) || !Number.isSafeInteger(claims.expiresAt)
    || !provenanceShape(claims.provenance) || claims.nonce !== nonceOf(claims)
    || !provenanceAdmitted(claims.provenance, options.provenance)) throw new LiveHostError('handoff_evidence_missing');
  if (claims.scopeId !== options.scopeId) throw new LiveHostError('handoff_mismatch', 'scope_mismatch');
  return claims;
}
/** First admission only: inside the window that opens at the seal and lasts one lifetime, with exactly the sealed bytes. The
 * executor and the host read the same clock, so a future-dated seal is refused and never waited for. */
export function admitLocalCandidate(claims: LocalCompletionClaims, files: readonly CandidateFile[], now: number): void {
  if (now < claims.sealedAt || now >= claims.expiresAt || claims.expiresAt - claims.sealedAt > HANDOFF_LIFETIME_MS) {
    throw new LiveHostError('handoff_expired');
  }
  if (candidateDigest(files) !== claims.candidateDigest) throw new LiveHostError('candidate_bytes_mismatch');
}

export function signLocalReceipt(body: Omit<LocalPublicationReceipt, 'signature' | 'v' | 'kid'>, signer: SigningKey): LocalPublicationReceipt {
  assertSigner(signer);
  const unsigned = { v: 1 as const, kid: signer.kid, ...body };
  return { ...unsigned, signature: signed(LOCAL_RECEIPT_TAG, unsigned, signer.key) };
}
export function verifyLocalReceipt(receipt: LocalPublicationReceipt, keys: KeyResolver): void {
  if (!isRecord(receipt) || !liveKeyId(receipt.kid)) throw new LiveHostError('receipt_invalid');
  const { signature, ...body } = receipt;
  if (receipt.v !== 1 || !valid(LOCAL_RECEIPT_TAG, body, signature, keys(receipt.kid))) throw new LiveHostError('receipt_invalid');
}
/** The release index row a receipt must bind, with the storage scope it was read under. */
export interface ReceiptIndexRow {
  readonly storageScopeId: string; readonly receiptId: string; readonly releaseId: string; readonly artifactId: string;
  readonly commitSha: string; readonly treeSha?: string; readonly manifestDigest: string;
  readonly candidateDigest: string; readonly jobId: string; readonly buildRunId?: string; readonly attempt?: number;
}
/** Verifies a ledger row of either origin under its own key set, in its scope and against its release index row. A local
 * receipt also signs its own ledger id and tree; the historical format has neither, so only the ledger key names it. It
 * keeps its original tag and keys: an archive key never authenticates a local receipt, nor the reverse. */
export function verifyStoredReceipt(stored: StoredPublicationReceipt, index: ReceiptIndexRow,
  keys: { local: KeyResolver; archive: KeyResolver }): void {
  const { receipt } = stored;
  if (stored.origin === 'local') {
    verifyLocalReceipt(stored.receipt, keys.local);
    if (stored.receipt.receiptId !== index.receiptId || stored.receipt.treeSha !== index.treeSha) throw new LiveHostError('receipt_invalid');
  } else if (stored.origin === 'd0-immo-archive') {
    const { signature, ...body } = stored.receipt;
    if (stored.receipt.v !== 1 || !liveKeyId(stored.receipt.kid)
      || !valid(RECEIPT_TAG, body, signature, keys.archive(stored.receipt.kid))) throw new LiveHostError('receipt_invalid');
  } else throw new LiveHostError('receipt_invalid');
  if (receipt.scopeId !== index.storageScopeId || receipt.releaseId !== index.releaseId
    || receipt.artifactId !== index.artifactId || receipt.commitSha !== index.commitSha
    || receipt.manifestDigest !== index.manifestDigest || receipt.candidateDigest !== index.candidateDigest
    || receipt.jobId !== index.jobId || receipt.runId !== index.buildRunId || receipt.attempt !== index.attempt) {
    throw new LiveHostError('receipt_invalid');
  }
}

/** Serializes every draft, binding-publication and job transition of one artifact. The Postgres live store takes the
 * same key first, so `live` always precedes the artifact, binding and job rows. */
export async function lockLiveArtifact(client: FinalizeTxClient, storageScopeId: string, artifactId: string): Promise<void> {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [liveLockKey({ storageScopeId, artifactId })]);
}
/** Forge facts read before the transaction; no forge call ever runs under the locks. */
export interface PublicationObservation {
  readonly headSha: string; readonly headTreeSha: string;
  /** The commit is the head or one of its ancestors. */
  readonly commitReachable: boolean;
  /** The verified head of the draft record at observation time, and whether `headSha` descends from it. */
  readonly previousHeadSha: string | null; readonly fastForward: boolean;
}
export interface LedgerJob {
  readonly jobId: string; readonly state: string; readonly kind: 'explicit' | 'idle'; readonly bindingGeneration: number;
  readonly commitSha: string; readonly expectedCurrentReleaseId: string | null; readonly fence: AttemptFence | null;
  /** Runtime lease the idle attempt was admitted under; any later wake takes a newer one. */
  readonly leaseEpoch: number | null;
}
/** Host-owned job and receipt rows, always on the supplied finalization client. */
export interface PublicationLedger {
  lockJob(client: FinalizeTxClient): Promise<LedgerJob | undefined>;
  publish(client: FinalizeTxClient, receipt: LocalPublicationReceipt): Promise<void>;
}
interface BindingRow {
  repo_id: string; branch: string; channel: string; personal_principal_id: string | null; attached_by: string;
  auto_publish: boolean; executor: string; state: string; generation: number; version: number;
  pending_job_id: string | null; pending_commit_sha: string | null; release_commit_sha: string | null;
}
export interface PublicationBinding {
  readonly repoId: string; readonly branch: string; readonly channel: string; readonly ownerId: string; readonly autoPublish: boolean;
}
const REFUSALS: Record<RecheckRefusal, () => ArtifactOperationError> = {
  scope_mismatch: () => refuse('access_denied', 'scope_mismatch'),
  publication_paused: () => refuse('git_binding_paused', 'publication_paused'),
  generation_mismatch: () => refuse('git_live_conflict', 'generation_mismatch', { reason: 'stale_fence' }),
  job_not_pending: () => refuse('git_build_job_mismatch', 'job_not_pending'),
  attempt_fenced: () => refuse('git_live_conflict', 'attempt_fenced', { reason: 'stale_fence' }),
  policy_refused: () => refuse('access_denied', 'policy_refused'),
  head_unreachable: () => refuse('git_sha_not_on_branch', 'head_unreachable'),
  release_conflict: () => refuse('pointer_conflict', 'release_conflict'),
  image_not_allowed: () => refuse('builder_unavailable', 'image_not_allowed'),
};
function refuse(kind: ConstructorParameters<typeof ArtifactOperationError>[0], reason: RecheckRefusal,
  publicDetails?: Record<string, unknown>) {
  return new ArtifactOperationError(kind, { cause: new LiveHostError('handoff_mismatch', reason),
    ...(publicDetails ? { publicDetails } : {}) });
}
/** The typed §8.3 refusal behind a publication failure, if any. */
export function recheckRefusalOf(error: unknown): RecheckRefusal | undefined {
  for (let at: unknown = error, depth = 0; at && depth < 8; at = (at as { cause?: unknown }).cause, depth++) {
    if (at instanceof LiveHostError) return at.reason;
  }
  return undefined;
}
export const publicationRefusal = (reason: RecheckRefusal): ArtifactOperationError => REFUSALS[reason]();

/** §5.3.1: a new verified commit since the last baseline, or the initial exception, and never the served commit again. */
export function automaticPublicationEligible(progress: Pick<LiveDraftRecord, 'latestVerifiedHeadSha' | 'progressSeq'
  | 'publicationBaselineSeq'>, input: { commitSha: string; servedCommitSha: string | null; initial: boolean }): boolean {
  return input.commitSha === progress.latestVerifiedHeadSha && input.commitSha !== input.servedCommitSha
    && (progress.progressSeq > progress.publicationBaselineSeq || input.initial);
}
/** §5.3.1 initial exception, from durable history only: the branch was created by the last attachment and nothing was
 * ever published from it. Wake, replay, re-attachment or pointer loss cannot recreate it. */
export async function initialUnpublishedBranch(client: FinalizeTxClient, storageScopeId: string, artifactId: string): Promise<boolean> {
  const { rows } = await client.query<{ initial: boolean }>(`SELECT b.channel = 'personal'
      AND EXISTS (SELECT 1 FROM artifacts.git_binding_events e WHERE e.storage_scope_id=b.storage_scope_id
        AND e.artifact_id=b.artifact_id AND e.action='attach' AND e.branch_created
        AND e.id > COALESCE((SELECT max(d.id) FROM artifacts.git_binding_events d WHERE d.storage_scope_id=b.storage_scope_id
          AND d.artifact_id=b.artifact_id AND d.action='detach'), 0))
      AND NOT EXISTS (SELECT 1 FROM artifacts.git_release_index i WHERE i.storage_scope_id=b.storage_scope_id
        AND i.repo_id=b.repo_id AND i.branch=b.branch) AS initial
    FROM artifacts.git_bindings b WHERE b.storage_scope_id=$1 AND b.artifact_id=$2`, [storageScopeId, artifactId]);
  return rows[0]?.initial === true;
}
const servedCommit = async (client: FinalizeTxClient, releaseId: string | null): Promise<string | null> => releaseId === null ? null
  : (await client.query<{ git_commit: string | null }>('SELECT git_commit FROM artifacts.releases WHERE id=$1', [releaseId])).rows[0]?.git_commit ?? null;

export interface LivePublicationOptions {
  readonly claims: LocalCompletionClaims; readonly observation: PublicationObservation; readonly ledger: PublicationLedger;
  readonly receiptKey: SigningKey; readonly actorId: string; readonly invocationId: string;
  /** Operator pause, read inside the transaction. */
  paused(): boolean;
  /** Current owner and automatic-publication authority, read inside the transaction on its client. */
  policy(client: FinalizeTxClient, binding: PublicationBinding): Promise<{ ownerAuthorized: boolean; automaticAuthorized: boolean }>;
  now(): number; id?(): string;
}
/** One participant per finalization attempt. `receipt()` is meaningful only after the coordinator reported a commit. */
export function createLivePublicationParticipant(options: LivePublicationOptions):
  PublicationParticipant & { receipt(): LocalPublicationReceipt | undefined } {
  const { claims, observation } = options;
  const scope = [claims.scopeId, claims.artifactId] as const;
  const identity: LiveIdentity = { storageScopeId: claims.scopeId, artifactId: claims.artifactId, bindingGeneration: claims.generation };
  let draft: LiveDraftRecord | undefined;
  let binding: BindingRow | undefined;
  let job: LedgerJob | undefined;
  let receipt: LocalPublicationReceipt | undefined;

  const event = (client: FinalizeTxClient, before: string | null, at: string) => client.query(
    `INSERT INTO artifacts.git_binding_events (storage_scope_id,artifact_id,actor_id,action,before_sha,after_sha,invocation_id,created_at)
     VALUES ($1,$2,$3,'publish',$4,$5,$6,$7)`, [...scope, options.actorId, before, claims.commitSha, options.invocationId, at]);
  /** An idle build never blocks editing, so its binding becomes pending only here. A wake holds the same lock and moves
   * the lease: whoever commits first wins, and the other one observes it. */
  async function claimIdle(client: FinalizeTxClient, row: BindingRow, at: string): Promise<void> {
    const runtime = draft?.runtime;
    if (runtime?.phase !== 'DORMANT' || runtime.leaseEpoch !== job?.leaseEpoch || !['attached', 'build_failed'].includes(row.state)
      || row.pending_job_id !== null) throw publicationRefusal('job_not_pending');
    await client.query(`UPDATE artifacts.git_bindings SET state='build_pending', state_detail=NULL, pending_job_id=$3,
      pending_commit_sha=$4, version=version+1, updated_at=$5 WHERE storage_scope_id=$1 AND artifact_id=$2`,
    [...scope, claims.jobId, claims.commitSha, at]);
    await event(client, row.release_commit_sha, at);
    Object.assign(row, { state: 'build_pending', pending_job_id: claims.jobId, pending_commit_sha: claims.commitSha, version: row.version + 1 });
  }
  /** Committed-head progress is reconciled under the fence before any publication (§5.3.1). */
  function reconcileProgress(now: number): LiveDraftRecord {
    if (!draft) return cleanLiveRecord(identity, observation.headSha, observation.headTreeSha, now);
    const next = structuredClone(draft);
    if (next.latestVerifiedHeadSha === observation.headSha) return next;
    if (next.latestVerifiedHeadSha !== observation.previousHeadSha) {
      throw new ArtifactOperationError('git_live_conflict', { publicDetails: { reason: 'transition_busy' } });
    }
    if (!observation.fastForward) throw new ArtifactOperationError('git_diverged');
    next.latestVerifiedHeadSha = observation.headSha; next.progressSeq++; next.lastProgressEventId = `head:${observation.headSha}`;
    return next;
  }
  return {
    receipt: () => receipt,
    async lockIdentity(client) {
      await lockLiveArtifact(client, ...scope);
      const { rows } = await client.query<{ record: LiveDraftRecord }>(`SELECT record FROM artifacts.live_drafts
        WHERE storage_scope_id=$1 AND artifact_id=$2 AND binding_generation=$3 FOR UPDATE`, [...scope, claims.generation]);
      draft = rows[0]?.record;
    },
    async lockObject(client) {
      const { rows } = await client.query<BindingRow>(`SELECT repo_id,branch,channel,personal_principal_id,attached_by,auto_publish,
        executor,state,generation,version,pending_job_id,pending_commit_sha,release_commit_sha FROM artifacts.git_bindings
        WHERE storage_scope_id=$1 AND artifact_id=$2 FOR UPDATE`, [...scope]);
      binding = rows[0];
      job = await options.ledger.lockJob(client);
    },
    async commit(client, unit) {
      if (!binding) throw publicationRefusal('scope_mismatch');
      const row = binding;
      const now = options.now(); const at = new Date(now).toISOString();
      const ownerId = row.personal_principal_id ?? row.attached_by;
      const policy = await options.policy(client, { repoId: row.repo_id, branch: row.branch, channel: row.channel, ownerId,
        autoPublish: row.auto_publish });
      const view = () => ({ scopeId: claims.scopeId, killSwitch: options.paused(), imageAllowlist: [],
        currentReleaseId: unit.previousReleaseId, headReachable: observation.commitReachable,
        binding: { artifactId: claims.artifactId, state: row.state, generation: row.generation, executor: row.executor,
          autoPublish: row.auto_publish, pendingJobId: row.pending_job_id, pendingCommitSha: row.pending_commit_sha, ownerId },
        job: job && { jobId: job.jobId, state: job.state, bindingGeneration: job.bindingGeneration, commitSha: job.commitSha,
          expectedCurrentReleaseId: job.expectedCurrentReleaseId, fence: job.fence },
        policy: { ...policy, automaticEligible: false } });
      // Scope, pause and generation come first, so a fenced attempt never reads as a progress conflict.
      const early = completionRecheck(view(), claims);
      if (early && ['scope_mismatch', 'publication_paused', 'generation_mismatch'].includes(early)) throw publicationRefusal(early);
      if (job?.kind !== claims.kind) throw publicationRefusal('job_not_pending');
      const releaseCommit = row.release_commit_sha;
      if (claims.kind === 'idle') await claimIdle(client, row, at);
      const next = reconcileProgress(now);
      const automaticEligible = claims.kind === 'idle' && observation.headSha === claims.commitSha
        && automaticPublicationEligible(next, { commitSha: claims.commitSha, servedCommitSha: await servedCommit(client, unit.previousReleaseId),
          initial: await initialUnpublishedBranch(client, ...scope) });
      const refusal = completionRecheck({ ...view(), policy: { ...policy, automaticEligible } }, claims);
      if (refusal) throw publicationRefusal(refusal);

      receipt = signLocalReceipt({ receiptId: (options.id ?? randomUUID)(), nonce: claims.nonce, scopeId: claims.scopeId,
        artifactId: claims.artifactId, jobId: claims.jobId, runId: claims.runId, attempt: claims.attempt,
        generation: claims.generation, releaseId: unit.releaseId, commitSha: claims.commitSha, treeSha: claims.treeSha,
        manifestDigest: unit.manifestDigest, candidateDigest: claims.candidateDigest, provenance: claims.provenance,
        observedHeadSha: observation.headSha, publishedAt: at }, options.receiptKey);
      await client.query('UPDATE artifacts.releases SET git_commit=$2 WHERE id=$1', [unit.releaseId, claims.commitSha]);
      // `sandbox` and `builder-attested` are the frozen G0 §2 values; the isolate facts are in the signed provenance.
      await client.query(`INSERT INTO artifacts.git_release_index (release_id,artifact_id,storage_scope_id,repo_id,branch,commit_sha,
        tree_sha,manifest_digest,candidate_digest,executor,verification,receipt_id,job_id,build_run_id,attempt,created_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'sandbox','builder-attested',$10,$11,$12,$13,$14)`, [unit.releaseId, claims.artifactId,
        claims.scopeId, row.repo_id, row.branch, claims.commitSha, claims.treeSha, unit.manifestDigest, claims.candidateDigest,
        receipt.receiptId, claims.jobId, claims.runId, claims.attempt, at]);
      const moved = await client.query(`UPDATE artifacts.git_bindings SET state='attached', state_detail=NULL, pending_job_id=NULL,
        pending_commit_sha=NULL, release_commit_sha=$3, head_commit_sha=$4, version=version+1, updated_at=$5
        WHERE storage_scope_id=$1 AND artifact_id=$2 AND version=$6`, [...scope, claims.commitSha, observation.headSha, at, row.version]);
      if (moved.rowCount !== 1) throw publicationRefusal('generation_mismatch');
      await event(client, releaseCommit, at);
      Object.assign(next, { publicationBaselineHeadSha: next.latestVerifiedHeadSha, publicationBaselineSeq: next.progressSeq,
        lastSuccessfulReleaseId: unit.releaseId, initialUnpublishedBranchEligible: false, rowVersion: next.rowVersion + 1, updatedAt: at });
      await client.query(`INSERT INTO artifacts.live_drafts(storage_scope_id,artifact_id,binding_generation,record) VALUES ($1,$2,$3,$4)
        ON CONFLICT (storage_scope_id,artifact_id,binding_generation) DO UPDATE SET record=EXCLUDED.record`,
      [...scope, claims.generation, JSON.stringify(next)]);
      await options.ledger.publish(client, receipt);
    },
  };
}

/** Closes a pending job on the caller's transaction, whose client already holds the live lock. The release, the index
 * and the draft stay untouched; a binding that moved on is left alone and reports false. */
export async function closePendingBuild(client: FinalizeTxClient, input: { storageScopeId: string; artifactId: string; jobId: string;
  state: 'attached' | 'build_failed'; detail: string | null; actorId: string; invocationId: string; now: number }): Promise<boolean> {
  const at = new Date(input.now).toISOString();
  const scope = [input.storageScopeId, input.artifactId];
  await client.query('SELECT id FROM artifacts.artifacts WHERE storage_scope_id=$1 AND id=$2 FOR UPDATE', scope);
  const { rows } = await client.query<{ pending_commit_sha: string }>(`SELECT pending_commit_sha FROM artifacts.git_bindings
    WHERE storage_scope_id=$1 AND artifact_id=$2 AND pending_job_id=$3 AND state='build_pending' FOR UPDATE`, [...scope, input.jobId]);
  if (!rows[0]) return false;
  await client.query(`UPDATE artifacts.git_bindings SET state=$3, state_detail=$4, pending_job_id=NULL, pending_commit_sha=NULL,
    version=version+1, updated_at=$5 WHERE storage_scope_id=$1 AND artifact_id=$2`, [...scope, input.state, input.detail, at]);
  await client.query(`INSERT INTO artifacts.git_binding_events (storage_scope_id,artifact_id,actor_id,action,before_sha,invocation_id,created_at)
    VALUES ($1,$2,$3,'publish',$4,$5,$6)`, [...scope, input.actorId, rows[0].pending_commit_sha, input.invocationId, at]);
  return true;
}
