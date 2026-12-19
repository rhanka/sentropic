import { isAllowedGitBranch, type GitRepositoryRegistry } from '@sentropic/artifacts';
import type { FinalizeTxClient } from '@sentropic/artifacts/server/commit-contract';
import type { GitInstallationLeasePort } from '@sentropic/cluster-mesh';
import { GIT_APP_TARGET_REGISTRY } from '../../cluster-mesh/github-app-host';
import { LiveError, type LiveKey } from './records';
import { rowOf, type RemoteRows } from './remote-live';
import { podName } from './pods';
import { parseInstallWorkspaces } from './workspace-subset';

/** Builder repositories (cm/api): `[{storageScopeId, repoId, locator, installationRef, allowedSubPaths}]`. */
export const BUILDER_REPOSITORIES_ENV = 'ARTIFACT_BUILDER_REPOSITORIES_JSON';
/** Git coordinates the host owns for one artifact binding generation (D0); the builder validates and records them. */
export interface ForgeBinding { repoId: string; branch: string; subPath: string }
export interface BuilderRepository {
  storageScopeId: string; repoId: string; locator: string; installationRef: string; allowedSubPaths: readonly string[];
  /** Workspace-scoped installs (e.g. `["ui"]`): when set, only the root-lockfile subset reachable from those
   * workspaces is streamed and installed, exactly `npm ci --workspace=<ws>` without `--include-workspace-root`.
   * Repository-wide: applies to every `allowedSubPaths` entry of this repository. An empty array (or any shape
   * or traversal violation) refuses the whole forge configuration (`forgeConfig` returns null, fail-closed). */
  installWorkspaces?: readonly string[];
}
/** The enabled SG0-app host: its registry targets, the lifecycle lease and the credential invalidation bus. */
export interface ForgeLeaseHost {
  targets: ReadonlyArray<{ locator: string; storageScopeId: string; repoId: string }>;
  acquire: GitInstallationLeasePort['acquire'];
  subscribe(subscriber: (event: { storageScopeId: string; repoId: string }) => Promise<void>): () => void;
}
export interface ForgeConfig { host: ForgeLeaseHost; repositories: readonly BuilderRepository[] }

const REF = /^enroll_[0-9a-fA-F-]{36}$/;
const TEXT = /^[\x21-\x7e]{1,256}$/;
const KEYS = 'allowedSubPaths,installationRef,locator,repoId,storageScopeId';
const KEYS_WS = 'allowedSubPaths,installWorkspaces,installationRef,locator,repoId,storageScopeId';
export const unconfigured = (): never => { throw new LiveError('builder_unavailable', 'forge_unconfigured'); };
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
/** `''` or relative segments without `.`, `..`, `\` or NUL. */
export const safeSubPath = (value: string) => value === '' || (!value.includes('\\') && !value.includes('\0')
  && value.split('/').every(part => part !== '' && part !== '.' && part !== '..'));

/** Closed body shape `{repoId, branch, subPath}`; grammar and registry checks come later (`admitBinding`). */
export function bindingOf(value: unknown): ForgeBinding | null {
  if (!record(value) || Object.keys(value).sort().join() !== 'branch,repoId,subPath') return null;
  const { repoId, branch, subPath } = value;
  if (typeof repoId !== 'string' || !TEXT.test(repoId) || typeof branch !== 'string' || branch.length < 1
    || branch.length > 255 || typeof subPath !== 'string' || subPath.length > 1024) return null;
  return { repoId, branch, subPath };
}

/** Absent, invalid or inconsistent with the enabled GitHub App host targets → null: every read refuses. */
export function forgeConfig(env: Readonly<Record<string, string | undefined>>, host: ForgeLeaseHost | null): ForgeConfig | null {
  const source = env[BUILDER_REPOSITORIES_ENV]?.trim();
  if (!host || !source) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(source); } catch { return null; }
  if (!Array.isArray(parsed) || parsed.length === 0) return null;
  const repositories: BuilderRepository[] = [];
  for (const entry of parsed) {
    if (!record(entry)) return null;
    const keys = Object.keys(entry).sort().join();
    const { storageScopeId, repoId, locator, installationRef, allowedSubPaths } = entry;
    let installWorkspaces: readonly string[] | undefined;
    if (keys === KEYS) installWorkspaces = undefined;
    else if (keys === KEYS_WS) {
      const parsedWorkspaces = parseInstallWorkspaces((entry as Record<string, unknown>).installWorkspaces);
      if (!parsedWorkspaces) return null;
      installWorkspaces = parsedWorkspaces;
    } else return null;
    if (typeof storageScopeId !== 'string' || !TEXT.test(storageScopeId) || typeof repoId !== 'string' || !TEXT.test(repoId)
      || typeof locator !== 'string' || !(GIT_APP_TARGET_REGISTRY as readonly string[]).includes(locator)
      || typeof installationRef !== 'string' || !REF.test(installationRef) || !Array.isArray(allowedSubPaths)
      || allowedSubPaths.length === 0 || allowedSubPaths.some(p => typeof p !== 'string' || !safeSubPath(p))) return null;
    if (!host.targets.some(t => t.locator === locator && t.storageScopeId === storageScopeId && t.repoId === repoId)) return null;
    if (repositories.some(r => r.storageScopeId === storageScopeId && r.repoId === repoId)) return null;
    repositories.push({ storageScopeId, repoId, locator, installationRef, allowedSubPaths: [...allowedSubPaths] as string[],
      ...(installWorkspaces ? { installWorkspaces } : {}) });
  }
  return { host, repositories };
}

/** Contract §1 validation order, before any forge call; closed refusals without detail. */
export function admitBinding(config: ForgeConfig | null, storageScopeId: string, binding: ForgeBinding): BuilderRepository {
  if (!config) return unconfigured();
  if (!config.host.targets.some(t => t.storageScopeId === storageScopeId && t.repoId === binding.repoId)) {
    throw new LiveError('git_repo_not_registered');
  }
  const repository = config.repositories.find(r => r.storageScopeId === storageScopeId && r.repoId === binding.repoId);
  if (!repository) throw new LiveError('git_repo_not_registered');
  if (!isAllowedGitBranch(binding.branch)) throw new LiveError('git_ref_not_allowed');
  if (!safeSubPath(binding.subPath) || !repository.allowedSubPaths.includes(binding.subPath)) throw new LiveError('git_ref_not_allowed');
  return repository;
}

/** Bindings per `(storageScopeId, artifactId, bindingGeneration)` in the remote-live rows, immutable per generation. */
export function createForgeBindings(rows: RemoteRows, config: ForgeConfig | null) {
  const row = (key: LiveKey, generation: number) => rowOf(podName(key), 'binding', generation);
  return {
    /** Contract §1 checks only: a build stores its binding with the job, recorded at the HostJob generation (R1). */
    validate: (key: LiveKey, binding: ForgeBinding): void => { admitBinding(config, key.storageScopeId, binding); },
    /** Validates, then records; another value for a recorded generation is 409 `binding_conflict`. */
    async admit(key: LiveKey, generation: number, binding: ForgeBinding): Promise<void> {
      admitBinding(config, key.storageScopeId, binding);
      await rows.update<ForgeBinding, void>(row(key, generation), current => {
        if (current && (current.repoId !== binding.repoId || current.branch !== binding.branch
          || current.subPath !== binding.subPath)) throw new LiveError('binding_conflict');
        return { next: current ? undefined : { ...binding }, result: undefined };
      });
    },
    read: (key: LiveKey, generation: number) => rows.read<ForgeBinding>(row(key, generation)),
  };
}
export type ForgeBindings = ReturnType<typeof createForgeBindings>;

/* CMF-3R — the binding and its lease resolved in this database: no builder configuration and no recorded generation. */

/** Current binding of one artifact, with the runtime lease of that same generation. */
export interface LocalBinding extends ForgeBinding {
  generation: number; state: string; channel: string; ownerId: string; executor: string; autoPublish: boolean;
  pendingJobId: string | null; pendingCommitSha: string | null; releaseCommitSha: string | null; currentReleaseId: string | null;
  /** Null: no session ever ran at this generation. */
  lease: { phase: string; leaseEpoch: number; liveSessionId: string; lastAccessAt: string } | null;
}
interface LocalBindingRow {
  repo_id: string; branch: string; sub_path: string; generation: string; state: string; channel: string; personal_principal_id: string | null;
  attached_by: string; executor: string; auto_publish: boolean; pending_job_id: string | null; pending_commit_sha: string | null;
  release_commit_sha: string | null; release_id: string | null; runtime: LocalBinding['lease'];
}
/** Read on the caller's client, so a transaction that holds the live lock sees the rows it is about to change. */
export async function readLocalBinding(client: FinalizeTxClient, key: LiveKey): Promise<LocalBinding | undefined> {
  const { rows } = await client.query<LocalBindingRow>(`SELECT b.*, c.release_id, d.record -> 'runtime' AS runtime
    FROM artifacts.git_bindings b
    LEFT JOIN artifacts.artifact_current c ON c.artifact_id = b.artifact_id
    LEFT JOIN artifacts.live_drafts d ON d.storage_scope_id = b.storage_scope_id AND d.artifact_id = b.artifact_id
      AND d.binding_generation = b.generation
    WHERE b.storage_scope_id = $1 AND b.artifact_id = $2`, [key.storageScopeId, key.artifactId]);
  const row = rows[0];
  return row && { repoId: row.repo_id, branch: row.branch, subPath: row.sub_path, generation: Number(row.generation), state: row.state,
    channel: row.channel, ownerId: row.personal_principal_id ?? row.attached_by, executor: row.executor, autoPublish: row.auto_publish,
    pendingJobId: row.pending_job_id, pendingCommitSha: row.pending_commit_sha, releaseCommitSha: row.release_commit_sha,
    currentReleaseId: row.release_id ?? null, lease: row.runtime ? { phase: row.runtime.phase, leaseEpoch: row.runtime.leaseEpoch,
      liveSessionId: row.runtime.liveSessionId, lastAccessAt: row.runtime.lastAccessAt } : null };
}
/** SG0 leases for locally owned bindings: the enrolled installation of a registered repository that the enabled GitHub
 * App host also targets. Anything else refuses before a token is requested. */
export function createLocalLeases(host: ForgeLeaseHost, registry: GitRepositoryRegistry): GitInstallationLeasePort {
  return {
    async acquire(input) {
      const repository = await registry.get(input.storageScopeId, input.repoId);
      if (!repository || repository.installationRef !== input.installationRef || !host.targets.some(target =>
        target.locator === repository.locator && target.storageScopeId === input.storageScopeId && target.repoId === input.repoId)) {
        throw new LiveError('git_repo_not_registered');
      }
      return host.acquire(input);
    },
  } as GitInstallationLeasePort;
}
