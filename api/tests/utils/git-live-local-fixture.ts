import { createHash, generateKeyPairSync, randomUUID, type KeyObject } from 'node:crypto';
import net from 'node:net';
import { Pool, type PoolClient } from 'pg';
import { vi } from 'vitest';
import { createGitRepositoryRegistry, GitForgeError, type GitForge, type GitRepository,
  type GitResolvedCommit, type GitTreeEntry } from '@sentropic/artifacts';
import { candidateDigest, type CandidateFile, type SigningKey } from '@sentropic/artifacts/live-host';
import { createMemoryBlobStore, type PublicationBlobStore } from '@sentropic/artifacts/server/publication';
import { sealLocalCompletion, type LocalCompletion } from '@sentropic/artifacts/server/publication-live';
import { createArtifactHost } from '../../src/services/artifacts/composition';
import type { LocalBuildRequest, LocalExecutionProvider, LocalExecutorPorts } from '../../src/services/artifacts/live/ports';
import { migrateCmFixtureDatabase } from './cm-fresh-database';
import { seedCmArtifactIdentity } from './cm-artifact-fixture';

/** Test-only executor identity: production composes no provider, so it stays explicitly unavailable. */
export const PROVENANCE = Object.freeze({ profile: 'isolate.local-isolated-vm.compile-only.v1',
  recipeKeys: ['a'.repeat(64)], mirrorManifestDigest: 'b'.repeat(64), compilerBundleDigest: 'c'.repeat(64),
  policyRevision: 'compile-policy.v1', descriptorDigest: 'd'.repeat(64) });
export const PROVENANCE_POLICY = Object.freeze({ profiles: [PROVENANCE.profile],
  mirrorManifestDigests: [PROVENANCE.mirrorManifestDigest], compilerBundleDigests: [PROVENANCE.compilerBundleDigest],
  policyRevisions: [PROVENANCE.policyRevision] });

const objectId = (kind: string, bytes: Buffer) =>
  createHash('sha1').update(Buffer.from(`${kind} ${bytes.length}\0`)).update(bytes).digest('hex');

/** Controlled forge with real Git object ids: the live service compares exact tree SHAs. No network. */
export function createControlledForge(files: Record<string, string> = {
  'ui/index.html': '<!doctype html><h1>A</h1>', 'ui/app.ts': 'export const version = "A";\n', 'README.md': 'fixture\n' }) {
  const blobs = new Map<string, Uint8Array>();
  const trees = new Map<string, GitTreeEntry[]>();
  const snapshots = new Map<string, Record<string, string>>();
  const commits = new Map<string, GitResolvedCommit>();
  const refs = new Map<string, string>();
  function build(values: Record<string, string>): string {
    const entries: GitTreeEntry[] = [];
    for (const name of new Set(Object.keys(values).map(path => path.split('/')[0]!))) {
      if (name in values) {
        const bytes = Buffer.from(values[name]!); const sha = objectId('blob', bytes); blobs.set(sha, bytes);
        entries.push({ path: name, sha, mode: '100644', type: 'blob', size: bytes.length });
      } else {
        const child = Object.fromEntries(Object.entries(values).filter(([path]) => path.startsWith(`${name}/`))
          .map(([path, text]) => [path.slice(name.length + 1), text]));
        entries.push({ path: name, sha: build(child), mode: '040000', type: 'tree' });
      }
    }
    const order = (entry: GitTreeEntry) => Buffer.from(entry.path + (entry.type === 'tree' ? '/' : ''));
    entries.sort((a, b) => Buffer.compare(order(a), order(b)));
    const sha = objectId('tree', Buffer.concat(entries.map(entry => Buffer.concat([
      Buffer.from(`${entry.mode.replace(/^0/, '')} ${entry.path}\0`), Buffer.from(entry.sha, 'hex')]))));
    trees.set(sha, entries);
    return sha;
  }
  const tree = (values: Record<string, string>) => { const sha = build(values); snapshots.set(sha, { ...values }); return sha; };
  const person = { name: 'Fixture', email: 'fixture@noreply.test' };
  function commit(treeSha: string, parents: string[], message: string, author = person, committer = person) {
    const sha = objectId('commit', Buffer.from(JSON.stringify({ treeSha, parents, message, author, committer })));
    commits.set(sha, { sha, treeSha, parents, message, author, committer });
    return sha;
  }
  const initial = commit(tree(files), [], 'bootstrap');
  refs.set('main', initial);
  const missing = (): never => { throw new GitForgeError('missing'); };
  const forge: GitForge = {
    repositoryId: vi.fn(async () => '123'),
    resolve: vi.fn(async (_context, ref) => commits.get(refs.get(ref) ?? ref) ?? missing()),
    tree: vi.fn(async (_context, sha) => trees.get(sha) ?? missing()),
    blob: vi.fn(async (_context, sha) => blobs.get(sha) ?? missing()),
    createTree: vi.fn(async (_context, base, changes) => {
      const values = { ...(snapshots.get(base) ?? missing()) };
      for (const change of changes) { if (change.text === null) delete values[change.path]; else values[change.path] = change.text; }
      return tree(values);
    }),
    createCommit: vi.fn(async (_context, input) =>
      commit(input.treeSha, [input.parentSha], input.message, input.author, input.committer)),
    advance: vi.fn(async (_context, branch, expected, next) => {
      if (refs.get(branch) !== expected) throw new GitForgeError('conflict');
      refs.set(branch, next);
    }),
    createBranch: vi.fn(async (_context, branch, base) => {
      if (refs.has(branch)) throw new GitForgeError('conflict');
      refs.set(branch, base);
    }),
    isAncestor: vi.fn(async (_context, ancestor, descendant) => {
      for (let sha: string | undefined = descendant; sha; sha = commits.get(sha)?.parents[0]) if (sha === ancestor) return true;
      return false;
    }),
  };
  /** An external push on the branch: a fast-forward by default, or a rewritten history. */
  function push(branch: string, path: string, text: string, options: { rewrite?: boolean } = {}) {
    const head = commits.get(refs.get(branch)!)!;
    const next = commit(tree({ ...snapshots.get(head.treeSha)!, [path]: text }), options.rewrite ? [] : [head.sha], `push ${path}`);
    refs.set(branch, next);
    return next;
  }
  return { forge, initial, refs, commits, push };
}

/** Deterministic signed executor. `run` is explicit, so a test places a crash or a race between start and completion. */
export function createFixtureExecutor(clock: () => number = Date.now) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const signer: SigningKey = { kid: 'executor-1', key: privateKey };
  const requests: LocalBuildRequest[] = [];
  const state = { available: true, startFails: false, projectReady: true, stopFails: false };
  let ports: LocalExecutorPorts | undefined;
  const project = vi.fn(async () => ({ ready: state.projectReady }));
  const stop = vi.fn(async () => { if (state.stopFails) throw new Error('fixture stop failure'); });
  const provider: LocalExecutionProvider = bound => {
    ports = bound;
    return { admits: async () => state.available, keys: kid => kid === signer.kid ? publicKey : undefined,
      provenance: PROVENANCE_POLICY,
      async start(request) {
        if (state.startFails) throw new Error('fixture start failure');
        requests.push(request);
      },
      live: { project, stop } };
  };
  /** Output bytes depend only on the pinned commit, read through the request's source port. */
  async function outputs(request: LocalBuildRequest): Promise<CandidateFile[]> {
    const page = await request.source.read(['ui/index.html', 'ui/app.ts']);
    const text = (path: string) => page.find(file => file.path === path)!.text;
    return [{ path: 'index.html', bytes: Buffer.from(text('ui/index.html')) },
      { path: 'app.js', bytes: Buffer.from(`// compiled\n${text('ui/app.ts')}`) }];
  }
  function seal(request: LocalBuildRequest, files: readonly CandidateFile[], overrides: Record<string, unknown> = {},
    key: SigningKey = signer, now = clock()): LocalCompletion {
    return sealLocalCompletion({ scopeId: request.key.storageScopeId, artifactId: request.key.artifactId, jobId: request.jobId,
      kind: request.kind, runId: request.fence.runId, attempt: request.fence.attempt, generation: request.generation,
      commitSha: request.source.commitSha, treeSha: request.source.treeSha, provenance: PROVENANCE,
      candidateDigest: candidateDigest(files), expectedReleaseId: request.expectedReleaseId, ...overrides }, key, now);
  }
  return { provider, state, requests, project, stop, outputs, seal, signer,
    ports: () => ports!,
    last: (artifactId?: string) => requests.filter(request => !artifactId || request.key.artifactId === artifactId).at(-1)!,
    async run(request = requests.at(-1)!) {
      const files = await outputs(request);
      const outcome = await ports!.completion.complete(seal(request, files), files);
      if (outcome.state !== 'published') throw new Error(`fixture build was not published: ${outcome.reason}`);
      return outcome.receipt;
    } };
}

/** Holds one side of a race until the test lets it go on. */
export function gate() {
  let open!: () => void;
  const opened = new Promise<void>(resolve => { open = resolve; });
  return { opened, open };
}

/** Records every TCP destination of the process: only PostgreSQL (and an explicit blob endpoint) may appear. */
export function watchSockets() {
  const destinations = new Set<string>();
  const original = net.Socket.prototype.connect;
  const spy = vi.spyOn(net.Socket.prototype, 'connect').mockImplementation(function (this: net.Socket, ...args: any[]) {
    const input = (Array.isArray(args[0]) ? args[0][0] : args[0]) as { host?: string; port?: number; path?: string } | number;
    destinations.add(typeof input === 'object' ? String(input.port ?? input.path) : String(input));
    return (original as any).apply(this, args);
  } as any);
  return { destinations, restore: () => spy.mockRestore() };
}

/** Pool facade whose leased clients can fail one chosen statement; every statement records its backend client. */
export function faultPool(pool: Pool) {
  type Statement = { text: string; client: PoolClient };
  const log: Statement[] = [];
  const state: { before?: (statement: Statement) => void | Promise<void>; after?: (statement: Statement) => void | Promise<void> } = {};
  const wrapped = new WeakMap<PoolClient, PoolClient>();
  const wrap = (client: PoolClient) => {
    if (wrapped.has(client)) return wrapped.get(client)!;
    const proxy = new Proxy(client, { get(target, property) {
      if (property !== 'query') {
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      }
      return async (text: any, values?: any) => {
        const statement = { text: String(text?.text ?? text), client: target };
        log.push(statement);
        await state.before?.(statement);
        const result = await (target.query as any)(text, values);
        await state.after?.(statement);
        return result;
      };
    } });
    wrapped.set(client, proxy);
    return proxy;
  };
  const facade = new Proxy(pool, { get(target, property) {
    if (property === 'connect') return async () => wrap(await target.connect());
    const value = Reflect.get(target, property, target);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  return { pool: facade as Pool, log, state, reset() { log.length = 0; state.before = undefined; state.after = undefined; } };
}

const identity = { subject: 'alice', tenantId: 'tenant-a', clientId: 'app', credentialId: 'session-a' };
export type GitLiveWorld = Awaited<ReturnType<typeof createGitLiveWorld>>;

export async function createGitLiveWorld(options: { placement?: 'db' | 'object'; blobs?: (pool: Pool) => PublicationBlobStore;
  executor?: boolean; poolMax?: number; leaseReadsPool?: boolean } = {}) {
  const admin = new Pool({ connectionString: process.env.DATABASE_URL });
  const database = `git_live_${randomUUID().replaceAll('-', '')}`;
  await admin.query(`CREATE DATABASE "${database}"`);
  const url = new URL(process.env.DATABASE_URL!); url.pathname = `/${database}`;
  const ends: Promise<void>[] = [];
  // A bounded pool also bounds the wait for a connection, so a nested acquisition fails the test instead of hanging it.
  const pool = new Pool({ connectionString: url.toString(), idleTimeoutMillis: 0,
    ...(options.poolMax ? { max: options.poolMax, connectionTimeoutMillis: 5_000 } : {}) });
  pool.on('connect', client => ends.push(new Promise<void>(resolve => client.once('end', resolve))));
  await migrateCmFixtureDatabase(pool);
  await seedCmArtifactIdentity(pool, { otherUsers: ['bob'] });
  await pool.query(`INSERT INTO cm_identity.cm_tenant_memberships
    (user_id, tenant_id, status, tenant_role, decided_by, decided_at, updated_at)
    VALUES ('bob', 'tenant-a', 'approved', 'member', 'alice', now()::text, now()::text)`);
  await pool.query(`INSERT INTO cm_identity.cm_workspace_members (workspace_id, user_id, role) VALUES ('workspace-a', 'bob', 'editor')`);

  const faults = faultPool(pool);
  const blobs = options.blobs?.(pool) ?? createMemoryBlobStore();
  const currentIdentity = async () => ({ readable: true, writable: true });
  const base = { pool: faults.pool, blobs, quotaBytes: 50_000_000, currentIdentity, placementForSize: () => options.placement ?? 'object' } as const;
  // The opaque scope exists only after the first bind; the registry and the lease targets are keyed by it.
  const storageScopeId = (await createArtifactHost(base).bind(identity, 'workspace-a')).invocation.storageScopeId;

  const forge = createControlledForge();
  const controls = { now: Date.now(), paused: false, codeReaders: new Set(['alice']), linked: new Set(['alice', 'bob']),
    ownerActive: true };
  const executor = createFixtureExecutor(() => controls.now);
  const receipt = generateKeyPairSync('ed25519');
  const receiptKeys: Record<string, KeyObject> = { 'receipt-1': receipt.publicKey };
  const archive = generateKeyPairSync('ed25519');
  const archiveSigner: SigningKey = { kid: 'immo-1', key: archive.privateKey };
  const repository: GitRepository = { repoId: 'repo-a', storageScopeId, forge: 'github-app', locator: 'rhanka/fixture',
    installationRef: `enroll_${randomUUID()}`, webhookSecretRef: 'none', branchPrefix: 'artifact/', allowedSubPaths: [''],
    writablePaths: ['ui/**'], refusedWritePaths: ['api/**', 'deploy/**'],
    publicationPolicy: { personalBranchPrefix: 'artifact/p/', sharedPublishers: [], delegatedPublication: 'personal-only' },
    canWrite: true, codePolicyRef: 'fixture' };
  const leaseAcquire = vi.fn(async () => {
    // The product lease host keeps its credential envelopes in this same database, behind this same pool.
    if (options.leaseReadsPool) await pool.query('SELECT 1');
    return { token: 'fixture-lease', repositoryId: '123', expiresAt: '2099-01-01T00:00:00Z',
      permissions: { contents: 'write', metadata: 'read' } as const, credentialVersion: 'v1' };
  });
  const leaseHost = { targets: [{ locator: repository.locator, storageScopeId, repoId: repository.repoId }],
    acquire: leaseAcquire, subscribe: () => () => undefined };
  const onRevoked = vi.fn(async () => undefined);
  const workerEvents: unknown[] = [];
  const build = (overrides: { executor?: LocalExecutionProvider | null } = {}) => createArtifactHost({ ...base, gitLive: {
    registry: createGitRepositoryRegistry([repository]), forge: forge.forge, leaseHost,
    codeRights: { canReadCode: async input => controls.codeReaders.has(input.actorId) },
    directory: { resolve: async input => controls.linked.has(input.principalId)
      ? { name: input.principalId, email: `${input.principalId}@users.noreply.test` } : null },
    committer: { name: 'Artifact App[bot]', email: 'app@users.noreply.test' }, cursorKey: Buffer.alloc(32, 42),
    draftKeys: { current: async () => ({ version: 'k1', key: Buffer.alloc(32, 9) }), resolve: async () => Buffer.alloc(32, 9) },
    ownerCredential: async () => ({ readable: controls.ownerActive, writable: controls.ownerActive }),
    receiptKey: () => ({ kid: 'receipt-1', key: receipt.privateKey }), receiptKeys: kid => receiptKeys[kid],
    onWorkerEvent: event => { workerEvents.push(event); },
    archiveReceiptKeys: kid => kid === archiveSigner.kid ? archive.publicKey : undefined,
    paused: () => controls.paused, now: () => controls.now, attemptTtlMs: 60_000,
    people: { resolvePrincipal: async (_scope, ref) => ref === 'ref-bob' ? 'bob' : undefined,
      describePrincipal: async () => undefined, onRevoked },
    ...(overrides.executor === null || options.executor === false ? {} : { executor: overrides.executor ?? executor.provider }),
  } });
  let host = build();
  let sequence = 0;
  const world = {
    pool, faults, blobs, forge, executor, controls, storageScopeId, receiptKeys, archiveSigner, repository, leaseAcquire, onRevoked, identity,
    receiptSigner: { kid: 'receipt-1', key: receipt.privateKey } as SigningKey,
    get host() { return host; }, get live() { return host.gitLive!; },
    /** A new process: every in-memory object is rebuilt from PostgreSQL and the blob store. */
    restart(overrides: Parameters<typeof build>[0] = {}) { host = build(overrides); return host; },
    async bind(subject = 'alice') { return host.bind({ ...identity, subject }, 'workspace-a'); },
    async call(operation: string, args: Record<string, unknown>, subject = 'alice') {
      return (await world.bind(subject)).gitLive!.execute(operation, args);
    },
    async ensure() {
      const response = await (await world.bind()).http({ method: 'POST', path: '/ensure',
        body: { bindingName: `view-${++sequence}`, idempotencyKey: `ensure-${sequence}` } });
      return (response.body as { artifactId: string }).artifactId;
    },
    async attach(args: Record<string, unknown> = {}) {
      const artifactId = (args.artifactId as string | undefined) ?? await world.ensure();
      const { git } = await world.call('git_attach', { artifactId, repoId: 'repo-a', baseRef: 'main', executor: 'sandbox',
        idempotencyKey: `attach-${artifactId}`, ...args });
      return { artifactId, branch: git.branch as string, git };
    },
    async write(artifactId: string, text: string, path = 'ui/index.html') {
      const state = await world.call('live_status', { artifactId });
      return world.call('live_write', { artifactId, expectedHeadSha: state.currentHeadSha, expectedLiveRevision: state.liveRevision,
        files: [{ path, text }], idempotencyKey: `write-${++sequence}` });
    },
    async commit(artifactId: string, text: string, path = 'ui/index.html') {
      const state = await world.call('live_status', { artifactId });
      return world.call('git_commit', { artifactId, expectedHeadSha: state.currentHeadSha, message: 'Update the view',
        files: [{ path, text }], idempotencyKey: `commit-${++sequence}` });
    },
    async edit(artifactId: string, text: string) { await world.write(artifactId, text); return world.commit(artifactId, text); },
    /** Session settles run after their response; a snapshot is stable only once the last one landed. */
    async quiet(artifactId: string, generation = 1) {
      for (const end = Date.now() + 10_000; Date.now() < end;) {
        const draft = await world.draft(artifactId, generation);
        if (!draft?.runtime || draft.runtime.phase === 'DORMANT' ||
          (draft.runtime.phase === 'LIVE' && draft.runtime.appliedRevision === draft.revision)) return draft;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      throw new Error(`session did not settle: ${JSON.stringify(workerEvents.slice(-3))}`);
    },
    async publish(artifactId: string, commitSha: string, expectedCurrentReleaseId?: string | null) {
      if (executor.state.projectReady) await world.quiet(artifactId);
      return world.call('git_publish', { artifactId, commitSha, expectedCurrentReleaseId: expectedCurrentReleaseId === undefined
        ? await world.current(artifactId) : expectedCurrentReleaseId, idempotencyKey: `publish-${++sequence}` });
    },
    /** edit -> commit -> publish request -> signed completion. */
    async released(artifactId: string, text: string) {
      const { commitSha } = await world.edit(artifactId, text);
      await world.publish(artifactId, commitSha);
      return { commitSha: commitSha as string, receipt: await executor.run() };
    },
    current: async (artifactId: string) => (await pool.query<{ release_id: string }>(
      'SELECT release_id FROM artifacts.artifact_current WHERE artifact_id=$1', [artifactId])).rows[0]?.release_id ?? null,
    binding: async (artifactId: string) => (await pool.query('SELECT * FROM artifacts.git_bindings WHERE artifact_id=$1', [artifactId])).rows[0],
    draft: async (artifactId: string, generation = 1) => (await pool.query(
      'SELECT record FROM artifacts.live_drafts WHERE artifact_id=$1 AND binding_generation=$2', [artifactId, generation])).rows[0]?.record,
    index: async (artifactId: string) => (await pool.query(
      'SELECT * FROM artifacts.git_release_index WHERE artifact_id=$1 ORDER BY created_at, release_id', [artifactId])).rows,
    receipts: async () => (await pool.query<{ key: string; value: string }>(
      `SELECT key, value FROM control.artifact_host_kv WHERE storage_scope_id='artifact-host-receipts/v1' ORDER BY key`)).rows,
    job: async (jobId: string) => { const { rows } = await pool.query<{ value: string }>(
      `SELECT value FROM control.artifact_host_kv WHERE storage_scope_id='artifact-local-build-jobs/v1' AND value::jsonb->>'jobId'=$1`,
      [jobId]); return rows[0] && JSON.parse(rows[0].value); },
    /** Everything one publication may change for an artifact. Equality of two snapshots proves the absence of residue. */
    async durable(artifactId: string) {
      const rows = async (sql: string) => (await pool.query(sql, [artifactId])).rows;
      return { current: await world.current(artifactId), binding: await world.binding(artifactId),
        releases: await rows('SELECT id, git_commit FROM artifacts.releases WHERE artifact_id=$1 ORDER BY id'),
        refs: await rows(`SELECT h.digest, h.holder FROM artifacts.blob_ref_holders h JOIN artifacts.releases r ON r.id::text=h.holder
          WHERE r.artifact_id=$1 ORDER BY 1,2`),
        index: await world.index(artifactId), draft: await world.draft(artifactId),
        events: await rows('SELECT action, before_sha, after_sha FROM artifacts.git_binding_events WHERE artifact_id=$1 ORDER BY id'),
        receipts: await world.receipts(),
        operations: (await pool.query('SELECT internal_key FROM artifacts.operation_receipts ORDER BY internal_key')).rows,
        quota: (await pool.query(`SELECT value FROM control.artifact_host_kv WHERE storage_scope_id=$1 AND key='quota/v1'`, [storageScopeId])).rows };
    },
    async close() {
      await pool.end(); await Promise.all(ends);
      await admin.query(`DROP DATABASE IF EXISTS "${database}"`); await admin.end();
    },
  };
  return world;
}
