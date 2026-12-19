import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { signLocalReceipt } from '@sentropic/artifacts/server/publication-live';
import { createGitLiveWorld, gate, type GitLiveWorld } from '../utils/git-live-local-fixture';

const FINALIZE = /INSERT INTO artifacts\.releases/;
const LOCK = /pg_advisory_xact_lock/;
const refusal = (kind: string, reason: string) => ({ kind, details: { cause: { code: 'handoff_mismatch', reason } } });

describe('CMF-3R local completion under concurrency', () => {
  let w: GitLiveWorld;
  beforeAll(async () => { w = await createGitLiveWorld(); });
  afterEach(() => { w.faults.reset(); });
  afterAll(() => w?.close());

  async function build(kind: 'explicit' | 'idle' = 'explicit') {
    const { artifactId } = await w.attach();
    const { commitSha } = await w.edit(artifactId, '<!doctype html><h1>B</h1>');
    if (kind === 'explicit') await w.publish(artifactId, commitSha, null);
    else {
      await w.quiet(artifactId);
      w.controls.now = Date.parse((await w.draft(artifactId)).runtime.lastAccessAt) + 900_001;
      await w.live.idle();
    }
    const request = w.executor.last(artifactId);
    expect(request).toMatchObject({ kind });
    return { artifactId, jobId: request.jobId, request, files: await w.executor.outputs(request) };
  }
  const submit = (completion: ReturnType<typeof w.executor.seal>, files: Parameters<typeof w.executor.seal>[1]) =>
    w.executor.ports().completion.complete(completion, files);

  it('cmf3r_failure_completion_race', async () => {
    const target = await build();
    const { completion } = w.executor.ports();
    const staging = gate(); const publish = gate();
    const put = w.blobs.putBlob.bind(w.blobs);
    const staged = vi.spyOn(w.blobs, 'putBlob').mockImplementation(async (key, bytes) => {
      staging.open(); await publish.opened; await put(key, bytes);
    });
    // The failure report read an unsealed job and now waits for its lock: the completion seals first, then stages its blobs.
    let completing: ReturnType<typeof submit> | undefined;
    w.faults.state.before = async ({ text }) => {
      if (!LOCK.test(text)) return;
      w.faults.state.before = undefined;
      completing = submit(w.executor.seal(target.request, target.files), target.files);
      completing.catch(() => undefined);
      await staging.opened;
    };
    try {
      await expect(completion.fail({ jobId: target.jobId, fence: target.request.fence, code: 'build_error' }))
        .rejects.toMatchObject(refusal('git_build_job_mismatch', 'job_not_pending'));
      expect(await w.job(target.jobId)).toMatchObject({ state: 'building', sealed: {} });
      expect(await w.binding(target.artifactId)).toMatchObject({ state: 'build_pending', pending_job_id: target.jobId });
    } finally { publish.open(); staged.mockRestore(); }
    expect(await completing).toMatchObject({ state: 'published' });
    expect(await w.index(target.artifactId)).toHaveLength(1);

    // The other order: the failure commits first, and the completion that follows publishes nothing.
    const failed = await build();
    await completion.fail({ jobId: failed.jobId, fence: failed.request.fence, code: 'build_error' });
    await expect(submit(w.executor.seal(failed.request, failed.files), failed.files))
      .rejects.toMatchObject(refusal('git_build_job_mismatch', 'job_not_pending'));
    expect((await w.durable(failed.artifactId)).releases).toEqual([]);

    // A resend that waits for the committing completion reads its receipt, not a refusal.
    const resent = await build();
    const sealed = w.executor.seal(resent.request, resent.files);
    let late: ReturnType<typeof submit> | undefined;
    w.faults.state.after = async ({ text }) => {
      if (!FINALIZE.test(text)) return;
      w.faults.state.after = undefined;
      late = submit(sealed, resent.files);
      late.catch(() => undefined);
      await vi.waitFor(async () => expect((await w.pool.query(`SELECT 1 FROM pg_locks WHERE locktype='advisory' AND NOT granted
        AND database=(SELECT oid FROM pg_database WHERE datname=current_database())`)).rowCount).toBe(1), 5_000);
    };
    const first = await submit(sealed, resent.files);
    expect(await late).toEqual(first);
    expect(await w.index(resent.artifactId)).toHaveLength(1);
  });

  it.each(['explicit', 'idle'] as const)('cmf3r_job_claims_before_transition (%s)', async kind => {
    const { artifactId, jobId, request, files } = await build(kind);
    const before = await w.durable(artifactId);
    const job = await w.job(jobId);
    const other = kind === 'explicit' ? 'idle' : 'explicit';
    const mismatched: Array<[Record<string, unknown>, object]> = [
      [{ expectedReleaseId: randomUUID() }, refusal('pointer_conflict', 'release_conflict')],
      [{ kind: other }, { code: 'handoff_evidence_missing' }],
      [{ generation: request.generation + 1 }, refusal('git_live_conflict', 'generation_mismatch')],
      [{ commitSha: w.forge.initial }, refusal('git_build_job_mismatch', 'job_not_pending')],
      [{ treeSha: '0'.repeat(40) }, { code: 'handoff_evidence_missing' }],
      [{ runId: randomUUID() }, refusal('git_live_conflict', 'attempt_fenced')],
      [{ attempt: request.fence.attempt + 1 }, refusal('git_live_conflict', 'attempt_fenced')],
    ];
    for (const [overrides, expected] of mismatched) {
      const label = `${kind} ${Object.keys(overrides)[0]}`;
      await expect(submit(w.executor.seal(request, files, overrides), files), label).rejects.toMatchObject(expected);
      expect(await w.job(jobId), label).toEqual(job);
      expect(await w.durable(artifactId), label).toEqual(before);
    }
    // The legitimate attempt is intact, and its receipt answers to its own claims only.
    const valid = w.executor.seal(request, files);
    const outcome = await submit(valid, files);
    expect(outcome).toMatchObject({ state: 'published', receipt: { jobId } });
    const published = await w.durable(artifactId);
    for (const [overrides, expected] of mismatched) {
      await expect(submit(w.executor.seal(request, files, overrides), files), `replay ${kind}`).rejects.toMatchObject(expected);
    }
    expect(await submit(valid, files)).toEqual(outcome);
    expect(await w.durable(artifactId)).toEqual(published);
  });

  it('cmf3r_admission_window', async () => {
    const { artifactId, jobId, request, files } = await build();
    const before = await w.durable(artifactId);
    const job = await w.job(jobId);
    for (const ahead of [1, 60_000, 3_600_000]) {
      await expect(submit(w.executor.seal(request, files, {}, undefined, w.controls.now + ahead), files), `+${ahead}`)
        .rejects.toMatchObject({ code: 'handoff_expired' });
    }
    expect(await w.job(jobId)).toEqual(job);
    expect(await w.durable(artifactId)).toEqual(before);
    expect(await submit(w.executor.seal(request, files), files)).toMatchObject({ state: 'published' });
  });

  it('cmf3r_receipt_replay', async () => {
    const { request, files } = await build();
    const completion = w.executor.seal(request, files);
    const outcome = await submit(completion, files);
    if (outcome.state !== 'published') throw new Error('expected a publication');
    const { receipt } = outcome;
    const row = (await w.receipts()).find(entry => entry.value.includes(receipt.receiptId))!;
    const store = (value: unknown) => w.pool.query(`UPDATE control.artifact_host_kv SET value=$2
      WHERE storage_scope_id='artifact-host-receipts/v1' AND key=$1`, [row.key, JSON.stringify({ origin: 'local', receipt: value })]);
    const { v: _v, kid: _kid, signature: _signature, ...body } = receipt;
    const signed = (change: object) => signLocalReceipt({ ...body, ...change }, w.receiptSigner);
    // An altered row, then authentic rows of another scope, receipt or tree: neither a read nor a resend returns them.
    for (const drifted of [{ ...receipt, observedHeadSha: '0'.repeat(40) }, signed({ scopeId: randomUUID() }), signed({ receiptId: randomUUID() }),
      signed({ treeSha: '0'.repeat(40) })]) {
      await store(drifted);
      await expect(submit(completion, files)).rejects.toMatchObject({ code: 'receipt_invalid' });
      await expect(w.live.receipt(w.storageScopeId, receipt.releaseId)).rejects.toMatchObject({ code: 'receipt_invalid' });
    }
    await store(receipt);
    expect(await submit(completion, files)).toEqual(outcome);
  });
});

describe('CMF-3R fair recovery', () => {
  let w: GitLiveWorld;
  beforeEach(async () => { w = await createGitLiveWorld(); });
  afterEach(() => w?.close());
  /** Every pass is a new process: fairness holds across restarts, not only inside one host. */
  const pass = async () => { w.restart(); return w.live.recover(); };

  it('cmf3r_recovery_beyond_limits (sessions)', async () => {
    /** Sessions of other scopes, ordered before every real one: healthy, or reviving for a binding that no longer exists. */
    const sessions = (first: number, last: number, phase: string, applied: string | null) => w.pool.query(`INSERT INTO artifacts.live_drafts
      SELECT '00000000-scope-' || lpad(n::text, 4, '0'), gen_random_uuid(), 1, jsonb_build_object('revision', 'r', 'runtime',
        jsonb_build_object('phase', $3::text, 'appliedRevision', $4::text, 'liveSessionId', gen_random_uuid(), 'leaseEpoch', 1, 'routeEpoch', 1,
          'ownerId', 'alice', 'lastAccessAt', $5::text)) FROM generate_series($1::int, $2::int) n`,
    [first, last, phase, applied, new Date(w.controls.now).toISOString()]);
    const stuck = async () => {
      const { artifactId } = await w.attach();
      w.executor.state.projectReady = false;
      await w.write(artifactId, `<!doctype html><h1>${artifactId}</h1>`);
      await vi.waitFor(async () => expect(w.executor.project.mock.calls.some(([input]: any) => input.key.artifactId === artifactId)).toBe(true));
      w.executor.state.projectReady = true;
      expect(await w.draft(artifactId)).toMatchObject({ runtime: { phase: 'REVIVING' } });
      return artifactId;
    };
    const phase = async (artifactId: string) => (await w.draft(artifactId)).runtime.phase;

    // 65 healthy sessions of other scopes cost nothing: one pass reaches the session that waits.
    await sessions(1, 65, 'LIVE', 'r');
    const behindHealthy = await stuck();
    await pass();
    expect(await phase(behindHealthy)).toBe('LIVE');

    // 130 sessions that never settle fill two pages; the waiting session is reached within one cycle of three.
    await sessions(101, 230, 'REVIVING', null);
    const behindStuck = await stuck();
    for (let passes = 0; passes < 3 && await phase(behindStuck) !== 'LIVE'; passes++) await pass();
    expect(await phase(behindStuck)).toBe('LIVE');
  }, 60_000);

  it('cmf3r_recovery_beyond_limits (jobs)', async () => {
    // 130 older jobs whose attempts stay open never hide a lost one.
    await w.pool.query(`INSERT INTO control.artifact_host_kv (storage_scope_id, key, value)
      SELECT 'artifact-local-build-jobs/v1', lpad(n::text, 64, '0'), jsonb_build_object('storageScopeId', $1::text, 'artifactId', gen_random_uuid(),
        'jobId', lpad(n::text, 64, '0'), 'kind', 'idle', 'state', 'building', 'requestHash', 'r', 'ownerId', 'alice', 'generation', 1, 'repoId', 'repo-a',
        'branch', 'artifact/p/x', 'subPath', '', 'commitSha', $2::text, 'treeSha', null, 'expectedReleaseId', null, 'leaseEpoch', 1,
        'fence', jsonb_build_object('runId', 'run', 'attempt', 1), 'attemptStartedAt', $3::bigint, 'createdAt', 1)::text
      FROM generate_series(1, 130) n`, [w.storageScopeId, w.forge.initial, w.controls.now + 3_600_000]);
    const { artifactId } = await w.attach();
    const { commitSha } = await w.edit(artifactId, '<!doctype html><h1>lost</h1>');
    w.executor.state.startFails = true;
    const { jobId } = await w.publish(artifactId, commitSha, null);
    w.executor.state.startFails = false;
    const seen = new Map<string, number>();
    const outcomes: unknown[] = [];
    for (let passes = 0; passes < 3; passes++) {
      const items = await pass();
      expect(items.length).toBeLessThanOrEqual(64);
      for (const item of items) seen.set(item.jobId, (seen.get(item.jobId) ?? 0) + 1);
      outcomes.push(...items.filter(item => item.jobId === jobId).map(item => item.outcome));
    }
    expect(outcomes[0]).toBe('started');
    // One cycle visits every open job.
    expect(seen.size).toBe(131);
    expect(await w.executor.run(w.executor.last(artifactId))).toMatchObject({ jobId });
  }, 60_000);
});

describe('CMF-3R bounded connections', () => {
  /** One editing flow, from the attachment to the served release and an invited reader. */
  async function flow(w: GitLiveWorld) {
    const { artifactId } = await w.attach();
    await w.write(artifactId, '<!doctype html><h1>B</h1>');
    const read = await w.call('live_read', { artifactId, paths: ['ui/index.html', 'ui/app.ts'] });
    expect(read).toMatchObject({ files: [{ text: '<!doctype html><h1>B</h1>' }, { path: 'ui/app.ts' }] });
    const { commitSha } = await w.commit(artifactId, '<!doctype html><h1>B</h1>');
    await w.publish(artifactId, commitSha, null);
    expect(await w.executor.run(w.executor.last(artifactId))).toMatchObject({ artifactId, commitSha });
    return artifactId;
  }

  it('cmf3r_pool_saturation (one connection)', async () => {
    // One connection is enough for a whole flow: no authorization read takes a second one while a live transaction is open.
    const single = await createGitLiveWorld({ poolMax: 1 });
    try {
      const artifactId = await flow(single);
      await single.write(artifactId, '<!doctype html><h1>shared</h1>');
      const { liveSessionId } = (await single.quiet(artifactId)).runtime;
      single.controls.codeReaders.add('bob');
      const { invitationId } = await single.call('live_invite', { artifactId, liveSessionId, userRef: 'ref-bob', expiresInSeconds: 3600, idempotencyKey: 'i' });
      await single.call('live_accept_invitation', { artifactId, invitationId, idempotencyKey: 'a' }, 'bob');
      expect(await single.call('live_read', { artifactId, paths: ['ui/index.html'] }, 'bob')).toMatchObject({ files: [{ text: '<!doctype html><h1>shared</h1>' }] });
      single.controls.now += 900_001;
      expect(await single.live.idle()).toMatchObject([{ artifactId, reason: null }]);
      await single.live.recover();
    } finally { await single.close(); }
  }, 60_000);

  it('cmf3r_pool_saturation (concurrent flows)', async () => {
    // Saturation: more concurrent flows than connections, with a lease host that reads the same pool under the live lock.
    const busy = await createGitLiveWorld({ poolMax: 3, leaseReadsPool: true });
    try {
      const flows = await Promise.allSettled(Array.from({ length: 12 }, () => flow(busy)));
      expect(flows.filter(result => result.status === 'rejected').map(result => String((result as PromiseRejectedResult).reason?.cause ?? (result as PromiseRejectedResult).reason))).toEqual([]);
      const { rows } = await busy.pool.query('SELECT count(*)::int AS releases FROM artifacts.git_release_index');
      expect(rows).toEqual([{ releases: 12 }]);
      expect(busy.pool.waitingCount).toBe(0);
    } finally { await busy.close(); }
  }, 60_000);
});
