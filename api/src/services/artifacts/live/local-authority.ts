import { AsyncLocalStorage } from 'node:async_hooks';
import type { Pool } from 'pg';
import { ArtifactOperationError, createGitPort, createGitToolService, createLiveService, createPostgresLiveStore, LIVE_IDLE_THRESHOLD_MS,
  type GitCodeRightsPort, type GitForge, type GitHumanDirectory, type GitIdentity, type GitInstallationLeasePort, type GitPort,
  type GitPortTarget, type GitRepositoryRegistry, type GitToolsDeps, type LiveAuthority, type LiveDraftRecord, type LiveIdentity, type LiveInvitationPort,
  type LiveKeyPort, type LiveServiceDeps, type LiveSessionService, type LiveStore, type LiveWorkerPort } from '@sentropic/artifacts';
import { createPostgresGitBindingStore } from '@sentropic/artifacts/adapters/postgres';
import { liveStoreDrafts, liveStoreFences } from '@sentropic/artifacts/live-host';
import type { FinalizeTxClient } from '@sentropic/artifacts/server/commit-contract';
import { artifactReadClient } from '../authorization';
import { localJobId } from './build-jobs';
import { readLocalBinding } from './forge-binding';
import { localTarget, type LocalAuthorization, type LocalPublication } from './local-publication';
import type { LocalExecutor, LocalSource } from './ports';
import { recoveryPage, type LocalBuildStore } from './postgres';
import type { LiveKey } from './records';

const LIVE_OPERATIONS = ['live_write', 'live_read', 'live_reset', 'live_status', 'live_control', 'git_commit',
  'live_invite', 'live_accept_invitation', 'live_revoke_invitation', 'live_invitations'] as const;
const TOOL_OPERATIONS = ['fetch_app_source', 'git_attach', 'git_publish'] as const;
export const LOCAL_GIT_LIVE_OPERATIONS = [...TOOL_OPERATIONS, ...LIVE_OPERATIONS] as const;

export interface LocalAuthorityDeps {
  readonly pool: Pool; /** Where live-locked transactions connect (`lockedUnitPool`). */ readonly units: Pool; readonly store: LocalBuildStore;
  readonly registry: GitRepositoryRegistry; readonly forge: GitForge; readonly leases: GitInstallationLeasePort;
  readonly codeRights: GitCodeRightsPort; readonly directory: GitHumanDirectory; readonly committer: GitIdentity;
  readonly cursorKey: Uint8Array; readonly draftKeys: LiveKeyPort; readonly people: Omit<LiveInvitationPort, 'qualified'>;
  readonly journal?: GitToolsDeps['journal']; readonly onWorkerEvent?: LiveServiceDeps['onWorkerEvent'];
  executor(): LocalExecutor | undefined;
  /** Current authority of a principal without a live request (binding owner in the background, invited reader). */
  authority(storageScopeId: string, principalId: string, client?: FinalizeTxClient): Promise<LocalAuthorization>;
  now(): number;
}
/** A verified request: its own credential answers for its actor, never for another principal. */
export interface LocalCaller { readonly actorId: string; readonly storageScopeId: string; readonly authorization: LocalAuthorization }
export interface IdleSession extends LiveKey { readonly jobId: string | null; readonly reason: string | null }

/**
 * Local git.live authority: every decision reads this database, the registry and the code-rights port again. It owns
 * the forge leases, the draft store and the session lifecycle; the executor only projects or stops what it is told to.
 * The live service asks it again inside its transactions: those reads run on the transaction's own client (`reader`), so a
 * request never waits for a second connection while it holds an artifact's lock.
 */
export function createLocalAuthority(deps: LocalAuthorityDeps) {
  /** The client is withdrawn when its transaction ends: work started inside one and still running afterwards reads the pool. */
  const unit = new AsyncLocalStorage<{ client?: FinalizeTxClient }>();
  const reader = (): FinalizeTxClient => unit.getStore()?.client ?? artifactReadClient(deps.pool);
  const bindings = createPostgresGitBindingStore(deps.pool);
  /** The binding read uses only `query`, so the transaction client serves it as a pool does. */
  const currentBinding = (storageScopeId: string, artifactId: string) =>
    createPostgresGitBindingStore(reader() as unknown as Pool).get(storageScopeId, artifactId);
  const sessions = createPostgresLiveStore(deps.units);
  const store: LiveStore = { ...sessions, transaction: (identity, action) => sessions.transaction(identity, async tx => {
    const current: { client?: FinalizeTxClient } = { client: tx.client };
    try { return await unit.run(current, () => action(tx)); } finally { current.client = undefined; }
  }) };
  const drafts = liveStoreDrafts(store, deps.draftKeys, deps.now);
  const fences = liveStoreFences(store);
  const codeRight = (storageScopeId: string, repoId: string, actorId: string) =>
    deps.codeRights.canReadCode({ storageScopeId, repoId, actorId }).then(value => value === true, () => false);
  const qualified = async () => {
    const executor = deps.executor();
    return executor?.live !== undefined && await executor.admits().then(value => value === true, () => false);
  };
  const artifact = async (storageScopeId: string, artifactId: string) => {
    const { rows } = await reader().query<{ owner_id: string; lifecycle_state: string }>(
      'SELECT owner_id, lifecycle_state FROM artifacts.artifacts WHERE storage_scope_id=$1 AND id=$2', [storageScopeId, artifactId]);
    if (rows[0]?.lifecycle_state !== 'active') throw new ArtifactOperationError('access_denied');
    return rows[0];
  };
  /** An active invitation to the session that runs now; a plain read, because it is asked under the live lock. */
  const invited = async (storageScopeId: string, artifactId: string, generation: number, principalId: string) => {
    const { rows } = await reader().query(`SELECT 1 FROM artifacts.live_invitations i JOIN artifacts.live_drafts d
      ON d.storage_scope_id=i.storage_scope_id AND d.artifact_id=i.artifact_id AND d.binding_generation=i.binding_generation
      WHERE i.storage_scope_id=$1 AND i.artifact_id=$2 AND i.binding_generation=$3 AND i.principal_id=$4 AND i.status='active'
        AND i.expires_at > $5 AND d.record #>> '{runtime,liveSessionId}' = i.live_session_id::text
        AND d.record #>> '{runtime,phase}' <> 'DORMANT'`, [storageScopeId, artifactId, generation, principalId, new Date(deps.now()).toISOString()]);
    return rows.length > 0;
  };

  /** Reads at one pinned commit. The code right of the target principal is checked again on every call. */
  function source(git: GitPort, target: GitPortTarget, commitSha: string, treeSha: string): LocalSource {
    return { commitSha, treeSha,
      async entries() {
        const snapshot = await git.snapshot!(target, commitSha);
        return snapshot.entries.filter(entry => entry.type === 'blob')
          .map(({ path, mode, size }) => ({ path, mode, ...(size === undefined ? {} : { size }) }));
      },
      async read(paths) {
        const found = new Map<string, string>();
        let cursor: string | undefined;
        do {
          const page = await git.read(target, cursor ? { commitSha, cursor } : { commitSha, paths: [...paths] });
          for (const file of page.files) {
            if (!('text' in file)) throw new ArtifactOperationError('omitted' in file ? 'limit_exceeded' : 'unprocessable');
            found.set(file.path, file.text);
          }
          cursor = page.nextCursor ?? undefined;
        } while (cursor);
        return paths.map(path => {
          const text = found.get(path);
          if (text === undefined) throw new ArtifactOperationError('not_found');
          return { path, text };
        });
      } };
  }

  /** The services of one request, or of the authority itself when no request is behind the work. `pending` names the sessions
   * that a re-drive settles, instead of the oldest ones of a scope. */
  function session(caller?: LocalCaller, pending?: LiveIdentity[]) {
    const member = async (storageScopeId: string, principalId: string) => (caller && caller.actorId === principalId
      && caller.storageScopeId === storageScopeId ? caller.authorization : await deps.authority(storageScopeId, principalId, reader())).current(reader());
    const git = createGitPort({ registry: deps.registry, leases: deps.leases, forge: deps.forge, directory: deps.directory,
      committer: deps.committer, cursorKey: deps.cursorKey, now: deps.now,
      async authorize(target, write) {
        if (caller && (caller.actorId !== target.principalId || caller.storageScopeId !== target.storageScopeId)) return false;
        const current = await member(target.storageScopeId, target.principalId);
        return current.readable && (!write || current.writable) && codeRight(target.storageScopeId, target.repoId, target.principalId);
      } });
    const live: LiveSessionService = createLiveService({ store: pending ? { ...store, pending: async () => pending } : store,
      keys: deps.draftKeys, git, worker, now: deps.now,
      ...(deps.onWorkerEvent ? { onWorkerEvent: deps.onWorkerEvent } : {}), invitations: { ...deps.people, qualified: true },
      async authorize({ actorId, storageScopeId }, artifactId): Promise<LiveAuthority> {
        const row = await artifact(storageScopeId, artifactId);
        const binding = await currentBinding(storageScopeId, artifactId);
        if (!binding || binding.state === 'detached') throw new ArtifactOperationError('git_not_attached');
        const repository = await deps.registry.get(storageScopeId, binding.repoId);
        if (!repository) throw new ArtifactOperationError('git_repo_not_registered');
        const current = await member(storageScopeId, actorId);
        return { binding, ownerId: row.owner_id, repository, target: localTarget(binding, actorId),
          canReadCode: current.readable && await codeRight(storageScopeId, binding.repoId, actorId),
          canWrite: current.writable && repository.canWrite,
          humanLinked: await deps.directory.resolve({ storageScopeId, principalId: actorId }) !== null,
          qualified: await qualified(),
          invited: actorId !== row.owner_id && await invited(storageScopeId, artifactId, binding.generation, actorId) };
      } });
    return { git, live, member };
  }

  /** Projection computes every fence and the ACK itself: an executor can only say that this exact revision is ready. */
  const worker: LiveWorkerPort = {
    async reconcile(identity) {
      const executor = deps.executor();
      if (!executor?.live || !await qualified()) throw new ArtifactOperationError('builder_unavailable');
      const binding = await bindings.get(identity.storageScopeId, identity.artifactId);
      if (!binding || binding.state === 'detached' || binding.generation !== identity.bindingGeneration) throw new ArtifactOperationError('git_not_attached');
      const fence = await fences.current(identity);
      const draft = await drafts.current(identity);
      if (!fence || !draft) throw new ArtifactOperationError('provider_unavailable');
      const target = localTarget(binding, fence.ownerId);
      const { treeSha } = await system.git.inspectCommit(target, draft.baseHeadSha);
      const answer = await executor.live.project({ key: { storageScopeId: identity.storageScopeId, artifactId: identity.artifactId },
        generation: identity.bindingGeneration, ...fence, revision: draft.revision, overlay: draft.overlay,
        source: source(system.git, target, draft.baseHeadSha, treeSha), invitation: await system.live.liveInvitationState(identity) });
      return { liveSessionId: fence.liveSessionId, leaseEpoch: fence.leaseEpoch, routeEpoch: fence.routeEpoch, revision: draft.revision,
        ready: answer.ready === true, ...(answer.failure ? { failure: answer.failure } : {}) };
    },
    async stop(input) {
      // The session may have been started by a provider this process no longer composes: it stays pending, never assumed gone.
      const executor = deps.executor();
      if (!executor?.live) throw new ArtifactOperationError('builder_unavailable');
      await executor.live.stop({ key: { storageScopeId: input.storageScopeId, artifactId: input.artifactId },
        generation: input.bindingGeneration, liveSessionId: input.liveSessionId, leaseEpoch: input.leaseEpoch });
    },
  };
  const system = session();

  /** One request of a verified caller. The build starts only after its binding is durably pending. */
  async function execute(caller: LocalCaller, publication: LocalPublication, operation: string, args: Record<string, unknown>,
    invocationId: string): ReturnType<LiveSessionService['execute']> {
    if (!(LOCAL_GIT_LIVE_OPERATIONS as readonly string[]).includes(operation)) throw new ArtifactOperationError('invalid_request');
    if (!(await caller.authorization.current()).readable) throw new ArtifactOperationError('access_denied');
    const { git, live, member } = session(caller);
    const invocation = { actorId: caller.actorId, storageScopeId: caller.storageScopeId, invocationId };
    if ((LIVE_OPERATIONS as readonly string[]).includes(operation)) return live.execute(operation, args, invocation);
    const result = await createGitToolService({ bindings, registry: deps.registry, codeRights: deps.codeRights, git, build: publication.build,
      ...(deps.journal ? { journal: deps.journal } : {}), now: () => new Date(deps.now()),
      authorize: async (inv, artifactId) => ({ ownerId: (await artifact(inv.storageScopeId, artifactId)).owner_id,
        canWrite: (await member(inv.storageScopeId, inv.actorId)).writable }) }).execute(operation, args, invocation);
    // The job is durable either way; `recover` starts it again when this attempt could not.
    if (operation === 'git_publish' && result.state === 'build_pending') await publication.dispatch(result.jobId).catch(() => undefined);
    return result;
  }

  interface SessionRow { cursor_key: string; storage_scope_id: string; artifact_id: string; binding_generation: string }
  interface Candidate extends SessionRow { record: LiveDraftRecord; superseded: boolean }
  /**
   * Stops one session and, for an idle one, makes its clean build durable in the same transaction. R4: a draft on a moved
   * base, an unresolved commit, or a missing or rewritten branch stops without a build. The draft itself is never touched.
   */
  async function stopSession(row: Candidate): Promise<IdleSession | undefined> {
    const key = { storageScopeId: row.storage_scope_id, artifactId: row.artifact_id };
    const runtime = row.record.runtime!;
    let head: { sha: string; tree: string; fastForward: boolean } | undefined;
    let reason = row.superseded ? 'binding_moved' : null as string | null;
    const before = row.superseded ? undefined : await readLocalBinding(artifactReadClient(deps.pool), key);
    if (before) {
      const target = localTarget({ ...before, ...key }, runtime.ownerId);
      try {
        const sha = await system.git.resolveRef(target, before.branch);
        const seen = row.record.latestVerifiedHeadSha;
        head = { sha, tree: (await system.git.inspectCommit(target, sha)).treeSha, fastForward: sha === seen || await system.git.isAncestor(target, seen, sha) };
      } catch (error) {
        // A forge outage keeps the session for the next pass; a typed refusal stops it without a build.
        if (!(error instanceof ArtifactOperationError) || error.kind === 'provider_unavailable') return undefined;
        reason = error.kind;
      }
    }
    return deps.store.transaction(key, async client => {
      const { rows } = await client.query<{ record: LiveDraftRecord }>(`SELECT record FROM artifacts.live_drafts WHERE storage_scope_id=$1
        AND artifact_id=$2 AND binding_generation=$3 FOR UPDATE`, [key.storageScopeId, key.artifactId, row.binding_generation]);
      const record = rows[0]?.record; const current = record?.runtime;
      const binding = await readLocalBinding(client, key);
      // Any access, edit or wake since the scan keeps the session: the whole decision is taken again under the lock.
      if (!record || !current || current.leaseEpoch !== runtime.leaseEpoch || current.phase !== runtime.phase
        || current.lastAccessAt !== runtime.lastAccessAt || record.latestVerifiedHeadSha !== row.record.latestVerifiedHeadSha) return undefined;
      const now = deps.now();
      if (head && !head.fastForward) reason = 'git_diverged';
      if (head && !reason) {
        if (record.latestVerifiedHeadSha !== head.sha) {
          Object.assign(record, { latestVerifiedHeadSha: head.sha, progressSeq: record.progressSeq + 1, lastProgressEventId: `head:${head.sha}` });
        }
        reason = record.pendingCommit ? 'commit_indeterminate'
          : record.changedPaths > 0 && record.baseHeadSha !== head.sha ? 'git_live_draft_conflict'
          : !binding || binding.generation !== Number(row.binding_generation) || binding.pendingJobId !== null
            || !['attached', 'build_failed'].includes(binding.state) || binding.executor !== 'sandbox' ? 'binding_busy' : null;
      }
      Object.assign(current, { phase: 'QUIESCING', routeEpoch: current.routeEpoch + 1, rowVersion: current.rowVersion + 1, stateDetail: reason });
      Object.assign(record, { rowVersion: record.rowVersion + 1, updatedAt: new Date(now).toISOString() });
      await client.query(`UPDATE artifacts.live_drafts SET record=$4 WHERE storage_scope_id=$1 AND artifact_id=$2 AND binding_generation=$3`,
        [key.storageScopeId, key.artifactId, row.binding_generation, JSON.stringify(record)]);
      if (!head || reason || !binding) return { ...key, jobId: null, reason };
      const jobId = localJobId(['idle', key.storageScopeId, key.artifactId, binding.generation, current.leaseEpoch]);
      await deps.store.save(client, { ...key, jobId, kind: 'idle', state: 'build_pending', requestHash: jobId, ownerId: binding.ownerId,
        generation: binding.generation, repoId: binding.repoId, branch: binding.branch, subPath: binding.subPath, commitSha: head.sha, treeSha: null,
        expectedReleaseId: binding.currentReleaseId, leaseEpoch: current.leaseEpoch, fence: null, attemptStartedAt: null, createdAt: now });
      return { ...key, jobId, reason: null };
    });
  }

  /** Settles exactly these sessions, scope by scope. */
  async function settle(identities: readonly LiveIdentity[]): Promise<void> {
    if (!deps.executor()?.live) return;
    for (const scope of new Set(identities.map(identity => identity.storageScopeId))) {
      await session(undefined, identities.filter(identity => identity.storageScopeId === scope)).live.redrive(scope);
    }
  }
  const SESSION = `d.storage_scope_id || ':' || d.artifact_id || ':' || d.binding_generation AS cursor_key,
    d.storage_scope_id, d.artifact_id, d.binding_generation`;
  const identityOf = (row: SessionRow): LiveIdentity => ({ storageScopeId: row.storage_scope_id,
    artifactId: row.artifact_id, bindingGeneration: Number(row.binding_generation) });

  return {
    execute, git: system.git, source: (target: GitPortTarget, commitSha: string, treeSha: string) => source(system.git, target, commitSha, treeSha),
    /** Durable re-drive of the sessions that still wait for the executor, one fair page per pass over every scope. A session that
     * runs its current revision waits for nothing, and costs nothing. */
    async redrive(): Promise<void> {
      if (!deps.executor()?.live) return;
      await settle((await recoveryPage<SessionRow>(deps.pool, 'sessions', `SELECT ${SESSION} FROM artifacts.live_drafts d
        WHERE d.record #>> '{runtime,phase}' IN ('REVIVING','QUIESCING','SAVING','DECOMMISSIONING') OR (d.record #>> '{runtime,phase}' = 'LIVE'
          AND d.record #>> '{runtime,appliedRevision}' IS DISTINCT FROM d.record ->> 'revision')`)).map(identityOf));
    },
    /** Amendment 1: idle strictly after 900 s without a qualifying access, and no absolute lifetime. A paused, detached or
     * re-attached binding also ends the sessions of its former generation. The stopped sessions are settled here; one fair page
     * per pass, so a session whose forge does not answer never hides the others. */
    async idle(limit?: number): Promise<IdleSession[]> {
      const rows = await recoveryPage<Candidate>(deps.pool, 'idle', `SELECT ${SESSION}, d.record,
          (b.artifact_id IS NULL OR b.generation <> d.binding_generation OR b.state IN ('paused','detached')) AS superseded
        FROM artifacts.live_drafts d LEFT JOIN artifacts.git_bindings b ON b.storage_scope_id=d.storage_scope_id AND b.artifact_id=d.artifact_id
        WHERE (d.record #>> '{runtime,phase}' = 'LIVE' AND d.record #>> '{runtime,lastAccessAt}' < $3)
          OR (d.record #>> '{runtime,phase}' IN ('LIVE','REVIVING')
            AND (b.artifact_id IS NULL OR b.generation <> d.binding_generation OR b.state IN ('paused','detached')))`,
      [new Date(deps.now() - LIVE_IDLE_THRESHOLD_MS).toISOString()], limit);
      const stopped: Array<{ session: IdleSession; identity: LiveIdentity }> = [];
      for (const row of rows) {
        const session = await stopSession(row).catch(() => undefined);
        if (session) stopped.push({ session, identity: identityOf(row) });
      }
      await settle(stopped.map(({ identity }) => identity));
      return stopped.map(({ session }) => session);
    },
  };
}
export type LocalAuthority = ReturnType<typeof createLocalAuthority>;
