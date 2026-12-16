import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import type { GitCodeRightsPort, GitForge, GitHumanDirectory, GitIdentity, GitRepositoryRegistry, GitToolsDeps, LiveInvitationPort,
  LiveKeyPort, LiveServiceDeps } from '@sentropic/artifacts';
import type { KeyResolver, SigningKey } from '@sentropic/artifacts/live-host';
import type { PublicationBlobStore } from '@sentropic/artifacts/server/publication';
import type { CurrentArtifactIdentity } from '../authorization';
import { createLocalLeases, type ForgeLeaseHost } from './forge-binding';
import { createLocalAuthority, type IdleSession, type LocalCaller } from './local-authority';
import { createLocalPublication, type LocalPublicationDeps, type RecoveredBuild } from './local-publication';
import { createPostgresLocalBuilds } from './postgres';
import type { LocalExecutionProvider, LocalExecutor } from './ports';

/** Every port is mandatory and host-owned, except the executor: without one, execution is explicitly unavailable. */
export interface LocalGitLiveOptions {
  registry: GitRepositoryRegistry;
  /** Transport and SG0-app lease host of the enrolled repositories; a lease is requested only for a registered target. */
  forge: GitForge; leaseHost: ForgeLeaseHost;
  /** Also read inside the publication unit, under its locks: a local decision on current state, never a forge call. */
  codeRights: GitCodeRightsPort;
  directory: GitHumanDirectory; committer: GitIdentity;
  cursorKey: Uint8Array; draftKeys: LiveKeyPort;
  people: Omit<LiveInvitationPort, 'qualified'>;
  /** Decides for a principal without a live request: the owner of a background build, or an invited reader. It must read
   * current account state on the supplied client; there is no default and no reuse of an earlier admission. */
  ownerCredential: CurrentArtifactIdentity;
  /** Current receipt signer, and every public key that may still verify a stored receipt. */
  receiptKey(): SigningKey; receiptKeys: KeyResolver;
  /** Retired receipt keys of the former application host; they verify imported rows only. */
  archiveReceiptKeys?: KeyResolver;
  /** Operator pause of every git.live publication. */
  paused(): boolean;
  /** An attempt without a completion for this long may be replaced, and so may a sealed one whose preparation did not end. */
  attemptTtlMs: number;
  now?: () => number;
  journal?: GitToolsDeps['journal']; onWorkerEvent?: LiveServiceDeps['onWorkerEvent'];
  executor?: LocalExecutionProvider;
}
/** What the artifact host lends: its database, its blob placement, its authorization and its commit coordinator. */
export interface LocalGitLiveHost extends Pick<LocalPublicationDeps, 'authority' | 'publisher'> {
  pool: Pool; units: Pool; blobs: PublicationBlobStore;
}

/**
 * Assembles the local git.live authority from host ports and this database only: no builder service, broker, remote host,
 * supervisor or pod client is reachable from here, and no timer is started. The host schedules `recover` and `idle`.
 */
export function createLocalGitLive(options: LocalGitLiveOptions, host: LocalGitLiveHost) {
  if (typeof options.ownerCredential !== 'function' || typeof options.paused !== 'function'
    || !Number.isSafeInteger(options.attemptTtlMs) || options.attemptTtlMs < 1) {
    throw new Error('Local git.live requires an owner credential authority, an operator pause and an attempt lifetime');
  }
  // Every receipt signed from now on must stay verifiable by the composed key set.
  if (!options.receiptKeys(options.receiptKey().kid)) throw new Error('Local git.live receipt signer has no public key');
  const now = options.now ?? Date.now;
  const store = createPostgresLocalBuilds(host.pool, host.units);
  let executor: LocalExecutor | undefined;
  const shared = { pool: host.pool, units: host.units, store, registry: options.registry, codeRights: options.codeRights, authority: host.authority,
    executor: () => executor, now };
  const authority = createLocalAuthority({ ...shared, forge: options.forge, leases: createLocalLeases(options.leaseHost, options.registry),
    directory: options.directory, committer: options.committer, cursorKey: options.cursorKey, draftKeys: options.draftKeys, people: options.people,
    ...(options.journal ? { journal: options.journal } : {}), ...(options.onWorkerEvent ? { onWorkerEvent: options.onWorkerEvent } : {}) });
  const publication = createLocalPublication({ ...shared, blobs: host.blobs, publisher: host.publisher, git: authority.git, source: authority.source,
    receiptKey: options.receiptKey, receiptKeys: options.receiptKeys, archiveReceiptKeys: options.archiveReceiptKeys ?? (() => undefined),
    paused: options.paused, id: randomUUID, attemptTtlMs: options.attemptTtlMs });
  executor = options.executor?.({ completion: publication.completion });

  return {
    bind: (caller: LocalCaller) => ({
      execute: (operation: string, args: Record<string, unknown>) => authority.execute(caller, publication, operation, args, randomUUID()),
    }),
    receipt: publication.receipt,
    status: publication.status,
    /** Stops idle and superseded sessions, then starts the clean builds whose session is confirmed gone. */
    async idle(): Promise<IdleSession[]> {
      const stopped = await authority.idle();
      for (const { jobId } of stopped) if (jobId) await publication.dispatch(jobId).catch(() => undefined);
      return stopped;
    },
    /** Settles interrupted sessions first, because an idle build waits for its stopped runtime, then interrupted builds. One
     * fair page of each per pass, on durable cursors: call it on a timer, from any replica. */
    async recover(): Promise<RecoveredBuild[]> {
      await authority.redrive();
      return publication.recover();
    },
  };
}
export type LocalGitLive = ReturnType<typeof createLocalGitLive>;
