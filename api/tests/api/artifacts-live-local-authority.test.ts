import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createPostgresGitReleaseIndexStore } from '@sentropic/artifacts/adapters/postgres';
import { verifyLocalReceipt } from '@sentropic/artifacts/server/publication-live';
import { createGitLiveWorld, watchSockets, type GitLiveWorld } from '../utils/git-live-local-fixture';

let w: GitLiveWorld;
beforeAll(async () => { w = await createGitLiveWorld(); });
afterAll(() => w?.close());

describe('CMF-3R local git.live authority', () => {
  it('cmf3r_local_git_live_edit_commit_publish_without_remote_builder', async () => {
    const sockets = watchSockets();
    const fetched = vi.spyOn(globalThis, 'fetch');
    try {
      // 1. An authorized editor against a registered repository.
      const { artifactId, git } = await w.attach();
      const a = w.forge.initial;
      expect(git).toMatchObject({ state: 'attached', executor: 'sandbox', headCommitSha: a, generation: 1 });
      // 2. Draft at commit A, edited and persisted as revision B.
      const opened = await w.call('live_status', { artifactId });
      expect(opened).toMatchObject({ baseHeadSha: a, dirty: false });
      const revised = await w.write(artifactId, '<!doctype html><h1>B</h1>');
      expect(revised.liveRevision).not.toBe(opened.liveRevision);
      // 3. A reconstructed service recovers B from PostgreSQL.
      w.restart();
      const recovered = await w.call('live_read', { artifactId, paths: ['ui/index.html'] });
      expect(recovered).toMatchObject({ liveRevision: revised.liveRevision, baseHeadSha: a,
        files: [{ path: 'ui/index.html', text: '<!doctype html><h1>B</h1>' }] });
      // 4. Commit the draft and submit the corresponding qualified candidate.
      const committed = await w.commit(artifactId, '<!doctype html><h1>B</h1>');
      const job = await w.publish(artifactId, committed.commitSha, null);
      expect(job).toMatchObject({ state: 'build_pending', commitSha: committed.commitSha });
      expect(w.executor.last()).toMatchObject({ jobId: job.jobId, kind: 'explicit', generation: 1, expectedReleaseId: null,
        source: { commitSha: committed.commitSha, treeSha: committed.treeSha } });
      const receipt = await w.executor.run();
      // 5. Release, index, receipt and baseline.
      const releaseId = await w.current(artifactId);
      expect(receipt).toMatchObject({ releaseId, jobId: job.jobId, artifactId, commitSha: committed.commitSha });
      const served = await (await w.bind()).http({ method: 'GET', path: `/meta/${artifactId}` });
      expect(served).toMatchObject({ status: 200, body: { currentReleaseId: releaseId } });
      expect(await createPostgresGitReleaseIndexStore(w.pool).get(w.storageScopeId, releaseId!)).toMatchObject({
        releaseId, commitSha: committed.commitSha, treeSha: committed.treeSha, jobId: job.jobId, receiptId: receipt.receiptId,
        candidateDigest: receipt.candidateDigest, verification: 'builder-attested', attempt: 1 });
      const stored = await w.live.receipt(w.storageScopeId, releaseId!);
      expect(stored).toEqual({ origin: 'local', receipt });
      expect(() => verifyLocalReceipt(receipt, kid => w.receiptKeys[kid])).not.toThrow();
      expect(await w.binding(artifactId)).toMatchObject({ state: 'attached', pending_job_id: null, pending_commit_sha: null,
        release_commit_sha: committed.commitSha, head_commit_sha: committed.commitSha });
      expect(await w.draft(artifactId)).toMatchObject({ publicationBaselineHeadSha: committed.commitSha,
        publicationBaselineSeq: 1, progressSeq: 1, lastSuccessfulReleaseId: releaseId, initialUnpublishedBranchEligible: false });
      expect((await w.durable(artifactId)).releases).toEqual([{ id: releaseId, git_commit: committed.commitSha }]);
      // 6. Zero builder, broker, remote-host, supervisor and pod calls: PostgreSQL is the only destination.
      expect(fetched).not.toHaveBeenCalled();
      expect([...sockets.destinations]).toEqual([new URL(process.env.DATABASE_URL!).port || '5432']);
    } finally { sockets.restore(); fetched.mockRestore(); }
  });

  it('cmf3r_no_remote_fallback', async () => {
    // The runtime import graph of the local composition: helpers of the legacy live, never one of its clients.
    expect(localRuntimeModules()).toEqual(['build-jobs', 'deadline', 'forge-binding', 'local-authority', 'local-composition',
      'local-publication', 'pods', 'postgres', 'recipe-diagnostics', 'recipes', 'records', 'remote-live', 'workspace-subset']);
    const sockets = watchSockets();
    const fetched = vi.spyOn(globalThis, 'fetch');
    const { state } = w.executor;
    const unavailable = { kind: 'builder_unavailable' };
    try {
      const { artifactId } = await w.attach();
      const { commitSha } = await w.edit(artifactId, '<!doctype html><h1>B</h1>');
      const spare = await w.ensure();
      const refusesExecution = async () => {
        const before = await w.durable(artifactId);
        const status = await w.call('live_status', { artifactId });
        await expect(w.call('live_write', { artifactId, expectedHeadSha: status.currentHeadSha, expectedLiveRevision: status.liveRevision,
          files: [{ path: 'ui/index.html', text: 'never' }], idempotencyKey: `refused-${Math.random()}` })).rejects.toMatchObject(unavailable);
        await expect(w.publish(artifactId, commitSha, null)).rejects.toMatchObject(unavailable);
        await expect(w.attach({ artifactId: spare })).rejects.toMatchObject({ ...unavailable, details: { publicDetails: { reason: 'executor_unavailable' } } });
        expect(await w.durable(artifactId)).toEqual(before);
      };
      await w.quiet(artifactId);
      // No provider, as production composes it; then a provider that is closed, or whose gate fails.
      w.restart({ executor: null });
      await refusesExecution();
      await w.live.recover();
      w.restart();
      state.available = false;
      await refusesExecution();
      w.restart({ executor: ports => ({ ...w.executor.provider(ports), admits: async () => { throw new Error('gate down'); } }) });
      await refusesExecution();
      state.available = true;
      w.restart();

      // A start that keeps failing ends as a typed local failure after bounded attempts, and the binding accepts edits again.
      state.startFails = true;
      const job = await w.publish(artifactId, commitSha, null);
      expect(job).toMatchObject({ state: 'build_pending' });
      const outcomes: string[] = [];
      for (let pass = 0; pass < 5; pass++) outcomes.push(...(await w.live.recover()).filter(item => item.jobId === job.jobId).map(item => item.outcome));
      expect(outcomes).toEqual(['unavailable', 'unavailable', 'failed']);
      expect(await w.live.status(w.storageScopeId, job.jobId)).toMatchObject({ state: 'build_failed', attempt: 3, code: 'attempts_exhausted' });
      expect(await w.binding(artifactId)).toMatchObject({ state: 'build_failed', state_detail: 'attempts_exhausted', pending_job_id: null });
      state.startFails = false;
      await w.write(artifactId, '<!doctype html><h1>C</h1>');
      await w.quiet(artifactId);

      // A provider that disappears with a build pending: the job waits, then ends; it is never handed to anything else.
      const second = await w.attach();
      const next = await w.edit(second.artifactId, '<!doctype html><h1>D</h1>');
      const held = await w.publish(second.artifactId, next.commitSha, null);
      w.restart({ executor: null });
      w.controls.now += 60_000;
      expect(await w.live.recover()).toContainEqual({ jobId: held.jobId, outcome: 'unavailable' });
      w.controls.now += 120_000;
      expect(await w.live.recover()).toContainEqual({ jobId: held.jobId, outcome: 'failed' });
      expect(await w.live.status(w.storageScopeId, held.jobId)).toMatchObject({ state: 'build_failed', code: 'executor_unavailable' });
      w.restart();

      // Forge outage and executor failures stay typed; a lease is never requested for an unregistered target.
      (w.forge.forge.resolve as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('socket hang up'));
      await expect(w.call('live_status', { artifactId })).rejects.toMatchObject({ kind: 'provider_unavailable' });
      const leases = w.leaseAcquire.mock.calls.length;
      w.repository.locator = 'rhanka/other';
      w.restart();
      await expect(w.call('live_status', { artifactId })).rejects.toMatchObject({ kind: 'provider_unavailable' });
      expect(w.leaseAcquire.mock.calls).toHaveLength(leases);
      w.repository.locator = 'rhanka/fixture';
      w.restart();

      expect(fetched).not.toHaveBeenCalled();
      expect([...sockets.destinations].filter(port => port !== (new URL(process.env.DATABASE_URL!).port || '5432'))).toEqual([]);
    } finally { Object.assign(state, { available: true, startFails: false }); w.restart(); sockets.restore(); fetched.mockRestore(); }
  });

  it('cmf3r_retained_draft_lifecycle', async () => {
    const IDLE = 900_000;
    const idle = async (artifactId: string, elapsed = IDLE + 1) => {
      await w.quiet(artifactId);
      w.controls.now = Date.parse((await w.draft(artifactId)).runtime.lastAccessAt) + elapsed;
      return (await w.live.idle()).find(item => item.artifactId === artifactId);
    };
    const start = async (artifactId: string) => {
      const state = await w.call('live_status', { artifactId });
      await w.call('live_control', { artifactId, action: 'start', expectedHeadSha: state.currentHeadSha, expectedLiveRevision: state.liveRevision,
        idempotencyKey: `start-${artifactId}-${state.currentHeadSha}-${w.controls.now}` });
      return w.quiet(artifactId);
    };
    const complete = async (artifactId: string) => {
      const request = w.executor.last(artifactId); const files = await w.executor.outputs(request);
      return w.executor.ports().completion.complete(w.executor.seal(request, files), files);
    };
    const builds = (artifactId: string) => w.executor.requests.filter(request => request.key.artifactId === artifactId).length;

    // Idle is strictly after 900 s, an access restarts it, and there is no absolute lifetime.
    const first = await w.attach();
    await w.edit(first.artifactId, '<!doctype html><h1>B</h1>');
    for (let access = 0; access < 3; access++) {
      expect(await idle(first.artifactId, IDLE)).toBeUndefined();
      await w.write(first.artifactId, `<!doctype html><h1>draft ${access}</h1>`);
    }
    // The dirty draft is retained: the clean build compiles the commit, and the revive projects the draft again.
    const b = w.forge.refs.get(first.branch)!;
    const stopped = await idle(first.artifactId);
    expect(stopped).toMatchObject({ jobId: expect.any(String), reason: null });
    const request = w.executor.last(first.artifactId);
    expect(request).toMatchObject({ kind: 'idle', source: { commitSha: b } });
    // R1-R3: the executor gets the pinned source and its fence only, never an environment, a credential or a repository policy.
    expect(Object.keys(request).sort()).toEqual(['expectedReleaseId', 'fence', 'generation', 'jobId', 'key', 'kind', 'source']);
    expect(await request.source.read(['ui/index.html'])).toEqual([{ path: 'ui/index.html', text: '<!doctype html><h1>B</h1>' }]);
    expect(await complete(first.artifactId)).toMatchObject({ state: 'published', receipt: { commitSha: b } });
    const releaseB = await w.current(first.artifactId);
    expect(await w.draft(first.artifactId)).toMatchObject({ changedPaths: 1, runtime: { phase: 'DORMANT' }, publicationBaselineSeq: 1, progressSeq: 1 });
    w.restart();
    await start(first.artifactId);
    expect(w.executor.project.mock.calls.at(-1)).toMatchObject([{ key: { artifactId: first.artifactId }, source: { commitSha: b },
      overlay: [{ path: 'ui/index.html', text: '<!doctype html><h1>draft 2</h1>' }] }]);

    // §5.3.1: an explicit ancestor stays served. Revive and idle build again, but nothing new is publishable.
    const a = w.forge.initial;
    const ancestor = await w.publish(first.artifactId, a);
    expect(await complete(first.artifactId)).toMatchObject({ state: 'published', receipt: { jobId: ancestor.jobId, commitSha: a, observedHeadSha: b } });
    const releaseA = await w.current(first.artifactId);
    expect(releaseA).not.toBe(releaseB);
    for (let cycle = 0; cycle < 2; cycle++) {
      const served = await w.durable(first.artifactId);
      expect(await idle(first.artifactId)).toMatchObject({ reason: null });
      expect(w.executor.last(first.artifactId)).toMatchObject({ kind: 'idle', source: { commitSha: b } });
      expect(await complete(first.artifactId)).toEqual({ state: 'built', reason: 'nothing_new' });
      const after = await w.durable(first.artifactId);
      expect({ ...after, draft: undefined }).toEqual({ ...served, draft: undefined });
      await start(first.artifactId);
    }
    // A later commit publishes once.
    const c = await w.commit(first.artifactId, '<!doctype html><h1>draft 2</h1>');
    await idle(first.artifactId);
    expect(await complete(first.artifactId)).toMatchObject({ state: 'published', receipt: { commitSha: c.commitSha } });
    await start(first.artifactId);
    await idle(first.artifactId);
    expect(await complete(first.artifactId)).toEqual({ state: 'built', reason: 'nothing_new' });

    // Initial exception: a branch created by the attachment publishes its base once, without any commit.
    const initial = await w.attach();
    await start(initial.artifactId);
    await idle(initial.artifactId);
    expect(await complete(initial.artifactId)).toMatchObject({ state: 'published', receipt: { commitSha: a } });
    await start(initial.artifactId);
    await idle(initial.artifactId);
    expect(await complete(initial.artifactId)).toEqual({ state: 'built', reason: 'nothing_new' });
    expect(await w.index(initial.artifactId)).toHaveLength(1);

    // R4: without automatic publication the idle build still runs and publishes nothing.
    const manual = await w.attach({ autoPublish: false });
    await w.edit(manual.artifactId, '<!doctype html><h1>manual</h1>');
    await idle(manual.artifactId);
    expect(await complete(manual.artifactId)).toEqual({ state: 'built', reason: 'policy_refused' });
    expect(await w.current(manual.artifactId)).toBeNull();

    // §5.4: a wake before the completion wins. The attempt is over, the edit stays, nothing is published.
    const wake = await w.attach();
    await w.edit(wake.artifactId, '<!doctype html><h1>wake</h1>');
    const raced = await idle(wake.artifactId);
    await w.write(wake.artifactId, '<!doctype html><h1>awake</h1>');
    const overtaken = { kind: 'git_build_job_mismatch', details: { cause: { reason: 'job_not_pending' } } };
    await expect(complete(wake.artifactId)).rejects.toMatchObject(overtaken);
    expect(await w.live.status(w.storageScopeId, raced!.jobId!)).toMatchObject({ state: 'cancelled' });
    expect(await w.current(wake.artifactId)).toBeNull();
    expect(await w.draft(wake.artifactId)).toMatchObject({ changedPaths: 1, runtime: { leaseEpoch: 2 } });
    // The same race one step later: the wake commits after the early check, before the publication locks.
    const pending = await idle(wake.artifactId);
    const late = w.executor.last(wake.artifactId); const output = await w.executor.outputs(late);
    const resolve = w.forge.forge.resolve as ReturnType<typeof vi.fn>; const original = resolve.getMockImplementation()!;
    resolve.mockImplementationOnce(async (...args: unknown[]) => { await w.write(wake.artifactId, '<!doctype html><h1>late</h1>'); return original(...args); });
    await expect(w.executor.ports().completion.complete(w.executor.seal(late, output), output)).rejects.toMatchObject(overtaken);
    expect(await w.live.status(w.storageScopeId, pending!.jobId!)).toMatchObject({ state: 'cancelled' });
    expect(await w.binding(wake.artifactId)).toMatchObject({ state: 'attached', pending_job_id: null });
    expect(await w.current(wake.artifactId)).toBeNull();
    // §5.5: a wake during the publication unit waits for its commit, then revives on top of it.
    await idle(wake.artifactId);
    const order: string[] = [];
    let waking: Promise<unknown> | undefined;
    w.faults.state.after = async ({ text }) => {
      if (!/INSERT INTO artifacts\.releases/.test(text)) return;
      w.faults.state.after = undefined;
      waking = w.write(wake.artifactId, '<!doctype html><h1>after</h1>').then(() => order.push('wake'));
      await new Promise(done => setTimeout(done, 200));
      order.push('unit');
    };
    expect(await complete(wake.artifactId)).toMatchObject({ state: 'published' });
    await waking;
    expect(order).toEqual(['unit', 'wake']);
    expect(await w.quiet(wake.artifactId)).toMatchObject({ publicationBaselineSeq: 1, changedPaths: 1, runtime: { phase: 'LIVE', leaseEpoch: 4 } });

    // An explicit publish during an idle build owns the binding; the idle completion is refused.
    const explicit = await w.attach();
    const edited = await w.edit(explicit.artifactId, '<!doctype html><h1>explicit</h1>');
    await idle(explicit.artifactId);
    const background = w.executor.last(explicit.artifactId);
    const job = await w.publish(explicit.artifactId, edited.commitSha, null);
    const files = await w.executor.outputs(background);
    await expect(w.executor.ports().completion.complete(w.executor.seal(background, files), files)).rejects.toMatchObject({ kind: 'git_build_job_mismatch' });
    expect(await complete(explicit.artifactId)).toMatchObject({ state: 'published', receipt: { jobId: job.jobId } });
    expect(await w.index(explicit.artifactId)).toHaveLength(1);

    // R4: a draft on a moved base, then a rewritten branch, stop without a build; the draft is retained.
    const moved = await w.attach();
    await w.write(moved.artifactId, '<!doctype html><h1>mine</h1>');
    w.forge.push(moved.branch, 'ui/app.ts', 'export const version = "external";\n');
    expect(await idle(moved.artifactId)).toMatchObject({ jobId: null, reason: 'git_live_draft_conflict' });
    const rewritten = await w.attach();
    await w.edit(rewritten.artifactId, '<!doctype html><h1>mine</h1>');
    await w.write(rewritten.artifactId, '<!doctype html><h1>kept</h1>');
    w.forge.push(rewritten.branch, 'ui/app.ts', 'export const version = "rewritten";\n', { rewrite: true });
    expect(await idle(rewritten.artifactId)).toMatchObject({ jobId: null, reason: 'git_diverged' });
    for (const { artifactId } of [moved, rewritten]) {
      expect(builds(artifactId)).toBe(0);
      expect(await w.draft(artifactId)).toMatchObject({ changedPaths: 1, runtime: { phase: 'DORMANT' } });
    }
    expect(await w.call('live_read', { artifactId: moved.artifactId, paths: ['ui/index.html'] })).toMatchObject({
      files: [{ path: 'ui/index.html', text: '<!doctype html><h1>mine</h1>' }] });

    // Invitations: the reader sees the running session only, and loses it on revocation or when the session stops.
    const shared = await w.attach();
    await w.write(shared.artifactId, '<!doctype html><h1>shared</h1>');
    const session = (await w.quiet(shared.artifactId)).runtime.liveSessionId as string;
    const read = () => w.call('live_read', { artifactId: shared.artifactId, paths: ['ui/index.html'] }, 'bob');
    w.controls.codeReaders.add('bob');
    const invite = async (key: string) => {
      const { invitationId } = await w.call('live_invite', { artifactId: shared.artifactId, liveSessionId: session, userRef: 'ref-bob',
        expiresInSeconds: 3600, idempotencyKey: `invite-${key}` });
      await expect(read()).rejects.toMatchObject({ kind: 'access_denied' });
      await w.call('live_accept_invitation', { artifactId: shared.artifactId, invitationId, idempotencyKey: `accept-${key}` }, 'bob');
      expect(await read()).toMatchObject({ files: [{ text: '<!doctype html><h1>shared</h1>' }] });
      return invitationId as string;
    };
    const invitationId = await invite('one');
    w.controls.codeReaders.delete('bob');
    await expect(read()).rejects.toMatchObject({ kind: 'access_denied' });
    w.controls.codeReaders.add('bob');
    await w.call('live_revoke_invitation', { artifactId: shared.artifactId, invitationId, idempotencyKey: 'revoke-one' });
    expect(w.onRevoked).toHaveBeenCalledWith(expect.objectContaining({ artifactId: shared.artifactId, invitationId, epoch: 2 }));
    await expect(read()).rejects.toMatchObject({ kind: 'access_denied' });
    await invite('two');

    // A paused binding ends the session of its former generation; the executor confirms the stop before DORMANT.
    await w.pool.query(`UPDATE artifacts.git_bindings SET state='paused', generation=generation+1, version=version+1 WHERE artifact_id=$1`, [shared.artifactId]);
    w.executor.state.stopFails = true;
    expect((await w.live.idle()).find(item => item.artifactId === shared.artifactId)).toMatchObject({ jobId: null, reason: 'binding_moved' });
    expect(await w.draft(shared.artifactId)).toMatchObject({ runtime: { phase: 'QUIESCING' } });
    await expect(read()).rejects.toBeDefined();
    w.executor.state.stopFails = false;
    w.restart();
    await w.live.recover();
    expect(await w.draft(shared.artifactId)).toMatchObject({ changedPaths: 1, runtime: { phase: 'DORMANT' } });
    expect(builds(shared.artifactId)).toBe(0);
  }, 60_000);
});

/** Value imports reachable from the local composition inside `live/`; a type-only import does not exist at run time. */
function localRuntimeModules(): string[] {
  const root = fileURLToPath(new URL('../../src/services/artifacts/live/', import.meta.url));
  const seen = new Set<string>();
  const visit = (name: string) => {
    if (seen.has(name)) return;
    seen.add(name);
    for (const [, clause, target] of readFileSync(`${root}${name}.ts`, 'utf8').matchAll(/^import ((?!type\b)[^;]*?)\s*from '\.\/([\w-]+)';/gm)) {
      const named = /^\{([\s\S]*)\}$/.exec(clause!.trim())?.[1];
      if (named === undefined || named.split(',').some(part => part.trim() && !part.trim().startsWith('type '))) visit(target!);
    }
  };
  visit('local-composition');
  return [...seen].sort();
}
