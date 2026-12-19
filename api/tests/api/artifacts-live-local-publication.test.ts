import { generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto';
import { CreateBucketCommand, GetObjectCommand, HeadBucketCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import type { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createPostgresDbBlobStore } from '@sentropic/artifacts/adapters/db-blob';
import { createS3BlobStore } from '@sentropic/artifacts/adapters/s3';
import type { PublicationBlobStore } from '@sentropic/artifacts/server/publication';
import { createGitLiveWorld, gate, PROVENANCE, type GitLiveWorld } from '../utils/git-live-local-fixture';

const FINALIZE = /INSERT INTO artifacts\.releases/;
const refusal = (kind: string, reason?: string) => ({ kind, ...(reason ? { details: { cause: { code: 'handoff_mismatch', reason } } } : {}) });

/** What the former application host signed: its own tag over sorted-key JSON. Independent of the package on purpose. */
function signArchived(body: Record<string, string | number>, key: KeyObject) {
  const message = JSON.stringify(Object.fromEntries(Object.entries(body).sort(([a], [b]) => a < b ? -1 : 1)));
  return { ...body, signature: sign(null, Buffer.from(`sentropic.sg4b.receipt.v1\n${message}`), key).toString('base64url') };
}

describe('CMF-3R local completion and publication', () => {
  let w: GitLiveWorld;
  beforeAll(async () => { w = await createGitLiveWorld(); });
  afterEach(() => { w.faults.reset(); w.controls.paused = false; w.controls.ownerActive = true; w.controls.codeReaders.add('alice'); });
  afterAll(() => w?.close());

  /** A pending explicit build with its candidate, not submitted yet. */
  async function pending(text = '<!doctype html><h1>B</h1>') {
    w.controls.now += 180_000; // below the 30 commits per hour and principal
    const { artifactId } = await w.attach();
    const { commitSha } = await w.edit(artifactId, text);
    const job = await w.publish(artifactId, commitSha, null);
    const request = w.executor.last();
    const files = await w.executor.outputs(request);
    return { artifactId, commitSha: commitSha as string, jobId: job.jobId as string, request, files };
  }
  const submit = (completion: ReturnType<typeof w.executor.seal>, files: Parameters<typeof w.executor.seal>[1]) =>
    w.executor.ports().completion.complete(completion, files);

  it('cmf3r_completion_fences', async () => {
    const { artifactId, jobId, request, files } = await pending();
    const other = await pending('<!doctype html><h1>other</h1>');
    const before = await w.durable(artifactId);
    const job = await w.job(jobId);
    const untouched = async () => {
      expect(await w.durable(artifactId)).toEqual(before);
      expect(await w.job(jobId)).toEqual(job);
    };
    const refused = async (overrides: Record<string, unknown>, expected: object) => {
      await expect(submit(w.executor.seal(request, files, overrides), files)).rejects.toMatchObject(expected);
      await untouched();
    };
    // Wrong scope: another storage scope, another artifact, or a job of another artifact.
    await refused({ scopeId: randomUUID() }, { code: 'handoff_mismatch', reason: 'scope_mismatch' });
    await refused({ artifactId: other.artifactId }, refusal('access_denied', 'scope_mismatch'));
    await refused({ jobId: other.jobId }, refusal('access_denied', 'scope_mismatch'));
    await refused({ jobId: 'f'.repeat(64) }, refusal('git_build_job_mismatch', 'job_not_pending'));
    // Stale generation, stale or foreign attempt, another commit, another release CAS.
    await refused({ generation: request.generation + 1 }, refusal('git_live_conflict', 'generation_mismatch'));
    await refused({ attempt: request.fence.attempt + 1 }, refusal('git_live_conflict', 'attempt_fenced'));
    await refused({ runId: randomUUID() }, refusal('git_live_conflict', 'attempt_fenced'));
    await refused({ commitSha: w.forge.initial }, refusal('git_build_job_mismatch', 'job_not_pending'));
    await refused({ treeSha: '0'.repeat(40) }, { code: 'handoff_evidence_missing' });
    // Two concurrent resends of the one valid completion commit once and read the same receipt.
    const completion = w.executor.seal(request, files);
    const outcomes = await Promise.all([submit(completion, files), submit(completion, files)]);
    expect(outcomes[0]).toMatchObject({ state: 'published' });
    expect(outcomes[1]).toEqual(outcomes[0]);
    const published = await w.durable(artifactId);
    expect(published.releases).toHaveLength(1);
    expect(published.index).toHaveLength(1);
    // A duplicate returns the stored receipt, even after its lifetime; another result of the same job is a replay.
    w.controls.now += 3_600_000;
    expect(await submit(completion, files)).toEqual(outcomes[0]);
    const changed = [{ path: 'index.html', bytes: Buffer.from('<!doctype html><h1>forged</h1>') }];
    await expect(submit(w.executor.seal(request, changed), changed)).rejects.toMatchObject({ code: 'handoff_replayed' });
    expect(await w.durable(artifactId)).toEqual(published);

    // A lost attempt is replaced, and its late completion is fenced out without effect.
    const lost = other.request;
    await w.live.recover();
    const replaced = w.executor.last();
    expect(replaced).toMatchObject({ jobId: other.jobId, fence: { attempt: lost.fence.attempt + 1 } });
    const held = await w.durable(other.artifactId);
    await expect(submit(w.executor.seal(lost, other.files), other.files))
      .rejects.toMatchObject(refusal('git_live_conflict', 'attempt_fenced'));
    await expect(w.executor.ports().completion.fail({ jobId: other.jobId, fence: lost.fence, code: 'build_error' }))
      .rejects.toMatchObject(refusal('git_live_conflict', 'attempt_fenced'));
    expect(await w.durable(other.artifactId)).toEqual(held);
    expect(await submit(w.executor.seal(replaced, other.files), other.files)).toMatchObject({ state: 'published',
      receipt: { attempt: 2 } });
  });

  it('cmf3r_reauthorize_at_finalize', async () => {
    /** Runs `change` inside the publication unit, right after its first provisional write. */
    const during = (change: () => void | Promise<void>) => {
      w.faults.state.after = async ({ text }) => { if (FINALIZE.test(text)) { w.faults.state.after = undefined; await change(); } };
    };
    const unpublished = async (artifactId: string) => {
      const rows = await w.durable(artifactId);
      expect({ current: rows.current, releases: rows.releases, refs: rows.refs, index: rows.index }).toEqual({ current: null, releases: [], refs: [], index: [] });
      expect(rows.draft).toMatchObject({ publicationBaselineSeq: 0, lastSuccessfulReleaseId: null });
      expect(rows.receipts.filter(row => row.value.includes(artifactId))).toEqual([]);
      expect(rows.binding).toMatchObject({ release_commit_sha: null });
    };
    const run = (p: Awaited<ReturnType<typeof pending>>) => submit(w.executor.seal(p.request, p.files), p.files);

    // Revoked code right, then a revoked workspace credential: refused before the unit, and inside it.
    for (const at of ['before', 'during'] as const) {
      const code = await pending();
      const revoke = () => { w.controls.codeReaders.delete('alice'); };
      if (at === 'before') revoke(); else during(revoke);
      await expect(run(code)).rejects.toMatchObject({ kind: 'access_denied' });
      w.controls.codeReaders.add('alice');
      await unpublished(code.artifactId);
      expect(await w.binding(code.artifactId)).toMatchObject({ state: 'build_failed', pending_job_id: null });

      const credential = await pending();
      const expire = () => { w.controls.ownerActive = false; };
      if (at === 'before') expire(); else during(expire);
      await expect(run(credential)).rejects.toMatchObject({ kind: 'access_denied' });
      w.controls.ownerActive = true;
      await unpublished(credential.artifactId);
      // A revoked job never publishes later, even when the right comes back.
      await w.live.recover();
      await unpublished(credential.artifactId);
    }
    // Operator pause: nothing is published while paused; the sealed candidate publishes once after it.
    const paused = await pending();
    during(() => { w.controls.paused = true; });
    await expect(run(paused)).rejects.toMatchObject(refusal('git_binding_paused', 'publication_paused'));
    await unpublished(paused.artifactId);
    await w.live.recover();
    await unpublished(paused.artifactId);
    w.controls.paused = false;
    expect(await w.live.recover()).toContainEqual({ jobId: paused.jobId, outcome: 'published' });
    expect((await w.durable(paused.artifactId)).releases).toHaveLength(1);

    // An owner pause of the binding moves its generation.
    const owner = await pending();
    await w.pool.query(`UPDATE artifacts.git_bindings SET state='paused', generation=generation+1, version=version+1, pending_job_id=NULL,
      pending_commit_sha=NULL WHERE artifact_id=$1`, [owner.artifactId]);
    await expect(run(owner)).rejects.toMatchObject({ kind: 'git_binding_paused' });
    await unpublished(owner.artifactId);

    // The release pointer moved after git_publish: the pinned CAS refuses, and the served release stays.
    const raced = await pending();
    const direct = await (await w.bind()).http({ method: 'POST', path: '/publish', body: { artifactId: raced.artifactId,
      idempotencyKey: `direct-${raced.artifactId}`, expectedCurrentReleaseId: null, profile: {},
      files: [{ path: 'index.html', mimeType: 'text/html', bytes: [...Buffer.from('<!doctype html><h1>direct</h1>')] }] } });
    expect(direct.status).toBe(201);
    const served = await w.current(raced.artifactId);
    await expect(run(raced)).rejects.toMatchObject({ kind: 'pointer_conflict' });
    expect(await w.current(raced.artifactId)).toBe(served);
    expect(await w.index(raced.artifactId)).toEqual([]);
    expect(await w.binding(raced.artifactId)).toMatchObject({ state: 'build_failed', release_commit_sha: null });
  });

  it('cmf3r_atomic_publication', async () => {
    const WRITE = /^\s*(INSERT|UPDATE|DELETE)\b/i;
    /** The coordinator opens its unit by locking the operation key; the unit is everything up to COMMIT on that client. */
    const opens = (text: string) => /FROM artifacts\.operation_keys[\s\S]*FOR UPDATE/.test(text);
    const unitWrites = (hit: (index: number, text: string) => void) => {
      let unit: unknown; let index = 0;
      return ({ text, client }: { text: string; client: unknown }) => {
        if (opens(text)) { unit = client; index = 0; return; }
        if (client !== unit) return;
        if (/^COMMIT/i.test(text)) { unit = undefined; hit(-1, text); } else if (WRITE.test(text)) hit(index++, text);
      };
    };
    // One reference publication lists every write of the unit, and proves that one client carries all of them.
    const reference = await pending();
    const writes: string[] = [];
    w.faults.reset();
    w.faults.state.before = unitWrites((index, text) => { if (index >= 0) writes.push(text); });
    await submit(w.executor.seal(reference.request, reference.files), reference.files);
    const opener = w.faults.log.find(entry => opens(entry.text))!.client;
    const published = /INTO artifacts\.(releases|git_release_index|artifact_current|live_drafts|operation_receipts|git_binding_events)/;
    expect(w.faults.log.filter(entry => WRITE.test(entry.text) && published.test(entry.text) && entry.client !== opener)).toEqual([]);
    for (const table of ['artifacts.releases', 'artifacts.artifact_current', 'artifacts.git_release_index', 'artifacts.git_bindings',
      'artifacts.git_binding_events', 'artifacts.live_drafts', 'control.artifact_host_kv', 'artifacts.operation_receipts', 'artifacts.object_intents']) {
      expect(writes.some(text => text.includes(table)), table).toBe(true);
    }

    // Every boundary: before and after each write, then before COMMIT (index -1).
    for (const at of [...writes.keys(), -1]) {
      for (const moment of at < 0 ? ['before'] as const : ['before', 'after'] as const) {
        const label = `${moment} ${at < 0 ? 'COMMIT' : `#${at} ${writes[at]!.trim().slice(0, 60)}`}`;
        const target = await pending();
        const before = await w.durable(target.artifactId);
        let failed = false;
        w.faults.state[moment] = unitWrites(index => {
          if (index !== at || failed) return;
          failed = true; throw Object.assign(new Error(`fault ${label}`), { code: 'XX000' });
        });
        await expect(submit(w.executor.seal(target.request, target.files), target.files), label).rejects.toBeDefined();
        w.faults.reset();
        expect(failed, label).toBe(true);
        expect(await w.durable(target.artifactId), label).toEqual(before);
        expect(await w.job(target.jobId), label).toMatchObject({ state: 'building', sealed: {} });
        // Nothing was lost either: the sealed completion publishes exactly once afterwards.
        expect(await w.live.recover(), label).toContainEqual({ jobId: target.jobId, outcome: 'published' });
        expect((await w.durable(target.artifactId)).index, label).toHaveLength(1);
      }
    }
  }, 180_000);

  it('cmf3r_provenance_replay', async () => {
    const target = await pending();
    const before = await w.durable(target.artifactId);
    const forged = generateKeyPairSync('ed25519').privateKey;
    const refused = async (completion: ReturnType<typeof w.executor.seal>, code: string, files = target.files) => {
      await expect(submit(completion, files)).rejects.toMatchObject({ code });
      expect(await w.durable(target.artifactId)).toEqual(before);
    };
    const seal = w.executor.seal;
    // Unknown signer, known kid with another key, altered claims, another signed message.
    await refused(seal(target.request, target.files, {}, { kid: 'executor-9', key: forged }), 'handoff_unauthenticated');
    await refused(seal(target.request, target.files, {}, { kid: 'executor-1', key: forged }), 'handoff_unauthenticated');
    const valid = seal(target.request, target.files);
    await refused({ ...valid, claims: { ...valid.claims, attempt: 9 } }, 'handoff_unauthenticated');
    // Authentic executor, but an identity the host does not admit or cannot read.
    for (const provenance of [{ ...PROVENANCE, profile: 'isolate.unknown.v1' }, { ...PROVENANCE, mirrorManifestDigest: '0'.repeat(64) },
      { ...PROVENANCE, compilerBundleDigest: '0'.repeat(64) }, { ...PROVENANCE, policyRevision: 'compile-policy.v0' },
      { ...PROVENANCE, recipeKeys: [] }, { ...PROVENANCE, recipeKeys: ['short'] }, { ...PROVENANCE, builderImageDigest: `sha256:${'0'.repeat(64)}` }]) {
      await refused(seal(target.request, target.files, { provenance }), 'handoff_evidence_missing');
    }
    // Other bytes than the sealed ones, and an expired completion.
    await refused(valid, 'candidate_bytes_mismatch', [{ path: 'index.html', bytes: Buffer.from('<!doctype html>') }]);
    await refused(seal(target.request, target.files, {}, undefined, w.controls.now - 600_000), 'handoff_expired');

    const outcome = await submit(valid, target.files);
    if (outcome.state !== 'published') throw new Error('expected a publication');
    const { receipt } = outcome;
    expect(receipt.provenance).toEqual(PROVENANCE);
    // The completion of one job cannot be replayed on another artifact.
    const next = await pending('<!doctype html><h1>next</h1>');
    await expect(submit({ ...valid, claims: { ...valid.claims, jobId: next.jobId } }, target.files)).rejects.toMatchObject({ code: 'handoff_unauthenticated' });
    // The ledger is verified on every read: rotation keeps the old key, and a removed key or an altered row refuses.
    expect(await w.live.receipt(w.storageScopeId, receipt.releaseId)).toEqual({ origin: 'local', receipt });
    const kept = w.receiptKeys['receipt-1']!;
    delete w.receiptKeys['receipt-1'];
    await expect(w.live.receipt(w.storageScopeId, receipt.releaseId)).rejects.toMatchObject({ code: 'receipt_invalid' });
    w.receiptKeys['receipt-1'] = kept;
    // The index is append-only in PostgreSQL, so only the receipt row can drift: an altered one, or an authentic one of another release.
    await expect(w.pool.query('UPDATE artifacts.git_release_index SET candidate_digest=$2 WHERE release_id=$1', [receipt.releaseId, '0'.repeat(64)]))
      .rejects.toThrow('append-only');
    const other = await submit(seal(next.request, next.files), next.files);
    if (other.state !== 'published') throw new Error('expected a publication');
    const row = (await w.receipts()).find(entry => entry.value.includes(receipt.receiptId))!;
    const store = (value: unknown) => w.pool.query(`UPDATE control.artifact_host_kv SET value=$2
      WHERE storage_scope_id='artifact-host-receipts/v1' AND key=$1`, [row.key, JSON.stringify(value)]);
    for (const drifted of [{ ...receipt, commitSha: '0'.repeat(40) }, other.receipt]) {
      await store({ origin: 'local', receipt: drifted });
      await expect(w.live.receipt(w.storageScopeId, receipt.releaseId)).rejects.toMatchObject({ code: 'receipt_invalid' });
    }
    // A historical receipt of the former application host keeps verifying, under its retired key and nothing else.
    const { receiptId: _id, generation: _generation, treeSha: _tree, provenance: _provenance, observedHeadSha: _head, publishedAt: _at,
      signature: _signature, ...shared } = receipt;
    const historical = { ...shared, kid: w.archiveSigner.kid, committedAt: w.controls.now };
    const archived = { origin: 'd0-immo-archive', receipt: signArchived(historical, w.archiveSigner.key) };
    await store(archived);
    expect(await w.live.receipt(w.storageScopeId, receipt.releaseId)).toEqual(archived);
    await store({ origin: 'local', receipt: archived.receipt });
    await expect(w.live.receipt(w.storageScopeId, receipt.releaseId)).rejects.toMatchObject({ code: 'receipt_invalid' });
    await store({ origin: 'd0-immo-archive', receipt: signArchived(historical, forged) });
    await expect(w.live.receipt(w.storageScopeId, receipt.releaseId)).rejects.toMatchObject({ code: 'receipt_invalid' });
  });
});

/** The real S3 adapter over a client that honours the two commands it sends, create-only PUT included. */
function memoryS3(): S3Client {
  const objects = new Map<string, Uint8Array>();
  const named = (name: string) => Object.assign(new Error(name), { name });
  return { async send(command: unknown) {
    if (command instanceof PutObjectCommand) {
      const key = command.input.Key!;
      if (command.input.IfNoneMatch === '*' && objects.has(key)) throw named('PreconditionFailed');
      objects.set(key, new Uint8Array(command.input.Body as Uint8Array));
      return {};
    }
    if (command instanceof GetObjectCommand) {
      const bytes = objects.get(command.input.Key!);
      if (!bytes) throw named('NoSuchKey');
      return { Body: { transformToByteArray: async () => new Uint8Array(bytes) } };
    }
    throw new Error('unexpected S3 command');
  } } as unknown as S3Client;
}
const minio = new S3Client({ endpoint: process.env.DOC_STORAGE_ENDPOINT, region: process.env.DOC_STORAGE_REGION ?? 'us-east-1', forcePathStyle: true,
  maxAttempts: 1, credentials: { accessKeyId: process.env.DOC_STORAGE_ACCESS_KEY ?? '', secretAccessKey: process.env.DOC_STORAGE_SECRET_KEY ?? '' } });
const bucket = `git-live-${randomUUID()}`;
/** CI starts no object storage for this suite: the live variant is then reported as skipped, never as passed. */
const reachable = await minio.send(new HeadBucketCommand({ Bucket: bucket }), { abortSignal: AbortSignal.timeout(2_000) })
  .then(() => true, (error: { $metadata?: { httpStatusCode?: number } }) => error.$metadata?.httpStatusCode === 404);

const placements: Array<{ name: string; placement: 'db' | 'object'; skip: boolean; blobs(pool: Pool): PublicationBlobStore }> = [
  { name: 'db', placement: 'db', skip: false, blobs: createPostgresDbBlobStore },
  { name: 's3 adapter', placement: 'object', skip: false, blobs: () => createS3BlobStore({ client: memoryS3(), bucket }) },
  { name: 's3 minio', placement: 'object', skip: !reachable, blobs: () => createS3BlobStore({ client: minio, bucket }) },
];
describe.each(placements)('CMF-3R crash recovery on $name placement', ({ name, placement, skip, blobs }) => {
  /** Fails the process at a chosen blob operation, as a crash would: nothing after it runs. */
  const crash: { put?: (index: number) => void | Promise<void> } = {};
  let w: GitLiveWorld;
  let puts = 0;
  beforeAll(async () => {
    if (skip) return;
    if (name === 's3 minio') await minio.send(new CreateBucketCommand({ Bucket: bucket }));
    w = await createGitLiveWorld({ placement, blobs: pool => {
      const store = blobs(pool);
      return { ...store, getBlob: key => store.getBlob(key), listKeys: prefix => store.listKeys(prefix), deleteBlob: key => store.deleteBlob(key),
        async putBlob(key, bytes) { await crash.put?.(puts++); await store.putBlob(key, bytes); } };
    } });
  });
  afterEach(() => { crash.put = undefined; puts = 0; w?.faults.reset(); });
  afterAll(() => w?.close());

  it.skipIf(skip)('cmf3r_crash_recovery_db_s3', async () => {
    const died = () => { throw Object.assign(new Error('process crash'), { code: 'XX000' }); };
    const served = async (artifactId: string, commitSha: string) => {
      const rows = await w.durable(artifactId);
      expect(rows.index).toHaveLength(1);
      expect(rows.releases).toEqual([{ id: rows.current, git_commit: commitSha }]);
      expect(rows.binding).toMatchObject({ state: 'attached', pending_job_id: null, release_commit_sha: commitSha });
      expect(await w.live.receipt(w.storageScopeId, rows.current!)).toMatchObject({ origin: 'local', receipt: { commitSha } });
      const { rows: stored } = await w.pool.query<{ placement: string }>(`SELECT DISTINCT b.placement FROM artifacts.blobs b
        JOIN artifacts.blob_ref_holders h ON h.digest=b.digest WHERE h.holder=$1`, [rows.current]);
      expect(stored).toEqual([{ placement }]);
    };
    const submit = (request = w.executor.last()) => w.executor.run(request);

    // 1. Session boundary: the edit is durable, the projection is lost with its process, then re-driven from PostgreSQL.
    const { artifactId } = await w.attach();
    w.executor.state.projectReady = false;
    await w.write(artifactId, '<!doctype html><h1>B</h1>');
    await vi.waitFor(() => expect(w.executor.project).toHaveBeenCalled());
    w.restart();
    w.executor.state.projectReady = true;
    expect(await w.call('live_status', { artifactId })).toMatchObject({ runtimeState: 'REVIVING', dirty: true, appliedRevision: null });
    await w.live.recover();
    const settled = await w.call('live_status', { artifactId });
    expect(settled).toMatchObject({ runtimeState: 'LIVE', appliedRevision: settled.liveRevision });

    // 3. Forge boundary: the branch moved, the acknowledgement was lost; the same command reconciles the same commit.
    const commit = { artifactId, expectedHeadSha: settled.currentHeadSha, message: 'Update the view',
      files: [{ path: 'ui/index.html', text: '<!doctype html><h1>B</h1>' }], idempotencyKey: `crash-commit-${artifactId}` };
    const advance = w.forge.forge.advance as ReturnType<typeof vi.fn>;
    const original = advance.getMockImplementation()!;
    advance.mockImplementationOnce(async (...args: unknown[]) => { await original(...args); died(); });
    await expect(w.call('git_commit', commit)).rejects.toBeDefined();
    const moved = w.forge.refs.get((await w.binding(artifactId)).branch)!;
    expect(moved).not.toBe(settled.currentHeadSha);
    w.restart();
    const committed = await w.call('git_commit', commit);
    expect(committed).toMatchObject({ commitSha: moved });
    expect(await w.draft(artifactId)).toMatchObject({ pendingCommit: null, latestVerifiedHeadSha: moved, progressSeq: 1 });

    // 4a. Candidate boundary: the job is durable, the executor never started; recovery admits a newer attempt.
    w.executor.state.startFails = true;
    const job = await w.publish(artifactId, moved, null);
    expect(job).toMatchObject({ state: 'build_pending' });
    w.executor.state.startFails = false;
    w.restart();
    expect(await w.live.recover()).toContainEqual({ jobId: job.jobId, outcome: 'started' });
    expect(w.executor.last()).toMatchObject({ jobId: job.jobId, fence: { attempt: 2 } });

    // 2. Blob boundary: the process dies between two object writes. No release exists and the candidate is incomplete,
    //    so the attempt is replaced; a late resend of the old candidate is fenced out.
    const interrupted = w.executor.last();
    crash.put = index => { if (index === 1) died(); };
    await expect(submit()).rejects.toBeDefined();
    crash.put = undefined;
    expect((await w.durable(artifactId)).releases).toEqual([]);
    w.restart();
    expect(await w.live.recover()).toContainEqual({ jobId: job.jobId, outcome: 'started' });
    await expect(submit(interrupted)).rejects.toMatchObject({ kind: 'git_live_conflict' });

    // 4b. Publication boundary: every blob is durable, the process dies before COMMIT; recovery finalizes the same candidate.
    w.faults.state.before = ({ text }) => { if (/INSERT INTO artifacts\.git_release_index/.test(text)) died(); };
    await expect(submit()).rejects.toBeDefined();
    w.faults.reset();
    expect((await w.durable(artifactId)).releases).toEqual([]);
    const started = w.executor.requests.length;
    w.restart();
    expect(await w.live.recover()).toContainEqual({ jobId: job.jobId, outcome: 'published' });
    expect(w.executor.requests).toHaveLength(started);
    await served(artifactId, moved);

    // 4c. The COMMIT succeeded and its acknowledgement was lost: the ledger answers, and nothing is published twice.
    const second = await w.attach();
    const next = await w.edit(second.artifactId, '<!doctype html><h1>C</h1>');
    await w.publish(second.artifactId, next.commitSha, null);
    let inside: unknown;
    w.faults.state.after = ({ text, client }) => {
      if (FINALIZE.test(text)) inside = client;
      if (client === inside && /^COMMIT/i.test(text)) { w.faults.state.after = undefined; throw Object.assign(new Error('lost ACK'), { code: 'ECONNRESET' }); }
    };
    const receipt = await submit();
    expect(receipt).toMatchObject({ commitSha: next.commitSha });
    w.restart();
    expect((await w.live.recover()).filter(item => item.jobId === receipt.jobId)).toEqual([]);
    await served(second.artifactId, next.commitSha);
  }, 60_000);

  const build = async (text: string) => {
    const { artifactId } = await w.attach();
    const { commitSha } = await w.edit(artifactId, `<!doctype html><h1>${text} ${artifactId}</h1>`);
    const { jobId } = await w.publish(artifactId, commitSha, null);
    return { artifactId, jobId: jobId as string, commitSha, request: w.executor.last(artifactId) };
  };
  const outcomes = async (passes: Array<typeof w.live>, jobId: string) => (await Promise.all(passes.map(live => live.recover())))
    .flat().filter(item => item.jobId === jobId).map(item => item.outcome).sort();
  /** Three replicas recover at the same time. */
  const overlap = (jobId: string) => outcomes([w.restart(), w.restart(), w.restart()].map(host => host.gitLive!), jobId);
  const served = async (target: Awaited<ReturnType<typeof build>>) => {
    const rows = await w.durable(target.artifactId);
    expect(rows.index).toHaveLength(1);
    expect(rows.releases).toEqual([{ id: rows.current, git_commit: target.commitSha }]);
  };
  /** Completes one build up to its blob writes, and leaves it there: none of its blobs is stored. */
  const staging = async (request: Parameters<typeof w.executor.run>[0]) => {
    const reached = gate(); const resume = gate();
    crash.put = async () => { reached.open(); await resume.opened; };
    const completing = w.executor.run(request);
    completing.catch(() => undefined);
    await reached.opened;
    return { completing, resume() { crash.put = undefined; resume.open(); } };
  };

  it.skipIf(skip)('cmf3r_preparation_ownership', async () => {
    // A healthy completion is staging its blobs: their absence proves nothing, and no overlapping pass touches the attempt.
    const healthy = await build('healthy');
    const slow = await staging(healthy.request);
    const held = await w.job(healthy.jobId);
    const started = w.executor.requests.length;
    expect(await overlap(healthy.jobId)).toEqual(['waiting', 'waiting', 'waiting']);
    expect(await w.job(healthy.jobId)).toEqual(held);
    expect(w.executor.requests).toHaveLength(started);
    slow.resume();
    expect(await slow.completing).toMatchObject({ attempt: 1 });
    await served(healthy);

    // The process died while staging: its ownership expires, exactly one pass replaces the attempt, and the old one is fenced out.
    const dead = await build('dead');
    const lost = await staging(dead.request);
    expect(await overlap(dead.jobId)).toEqual(['waiting', 'waiting', 'waiting']);
    w.controls.now += 60_000;
    expect(await overlap(dead.jobId)).toEqual(['started', 'waiting', 'waiting']);
    const replaced = w.executor.last(dead.artifactId);
    expect(replaced).toMatchObject({ jobId: dead.jobId, fence: { attempt: 2 } });
    lost.resume();
    await expect(lost.completing).rejects.toMatchObject({ kind: 'git_live_conflict' });
    expect((await w.durable(dead.artifactId)).releases).toEqual([]);
    expect(await w.executor.run(replaced)).toMatchObject({ attempt: 2 });
    await served(dead);
  }, 60_000);

  it.skipIf(skip)('cmf3r_durable_seal_kept', async () => {
    // A durable seal waits for its executor, however long it stays away, and is then published once without another build.
    const kept = await build('kept');
    w.faults.state.before = ({ text }) => {
      if (/INSERT INTO artifacts\.git_release_index/.test(text)) throw Object.assign(new Error('process crash'), { code: 'XX000' });
    };
    await expect(w.executor.run(kept.request)).rejects.toBeDefined();
    w.faults.reset();
    const { sealed, fence } = await w.job(kept.jobId);
    const absent = w.restart({ executor: null }).gitLive!;
    for (const elapsed of [0, 3_600_000]) {
      w.controls.now += elapsed;
      expect(await outcomes([absent], kept.jobId)).toEqual(['unavailable']);
      expect(await w.job(kept.jobId)).toMatchObject({ state: 'building', fence, sealed: { completion: sealed.completion, files: sealed.files } });
    }
    const requests = w.executor.requests.length;
    const recovered = await overlap(kept.jobId);
    expect(recovered.filter(outcome => outcome !== 'waiting')).toEqual(['published']);
    expect(w.executor.requests).toHaveLength(requests);
    await served(kept);
  }, 60_000);
});
