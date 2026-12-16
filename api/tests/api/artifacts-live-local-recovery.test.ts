import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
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
