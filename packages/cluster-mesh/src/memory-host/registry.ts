// What the owner enrolled: the one file both sides read. The hook reads it to
// decide, before any connection, that a folder is recorded; the host reads it
// again for every message, so a revocation or a stop applies at once. It holds
// no token, no key and no text. No engram import: hooks load this module.
import { createHash, timingSafeEqual } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import type { H2ANhiTrustBundleV1 } from '../nhi.js';
import type { H2AMandateRevocation } from '../runtime/h2a-mandate-verifier.js';
import type { ContentAuthorizationV1 } from './content-authorization.js';
import { isStateSegment, memoryStatePaths, readPrivateFile } from './paths.js';
import type { MemoryCli } from './wire.js';

export const ENROLMENT_SCHEMA = 'sentropic.memory-enrolment/v1';
/** The one tenant of a workstation: the account of its owner. */
export const WORKSTATION_TENANT = 'workstation-owner';
/** The owner's decision of 21/12/2026: one year. */
export const MAX_RETENTION_DAYS = 365;

export interface EnrolledClientV1 {
  readonly cli: MemoryCli;
  readonly tokenSha256: string;
  /** The key that signed the mandate; its private half no longer exists. */
  readonly kid: string;
  readonly mandate: unknown;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly revokedAt?: string;
}

/** One owner decision on recording. The host writes each one in the audit of the journal. */
export interface RecordingDecisionV1 {
  readonly id: string;
  readonly enrolled: boolean;
  readonly at: string;
  readonly reasonRef: string;
}

export interface EnrolledWorkspaceV1 {
  readonly workspaceId: string;
  /** Canonical path of the git worktree that is recorded. */
  readonly root: string;
  readonly retentionDays: number;
  readonly decisions: readonly RecordingDecisionV1[];
  readonly lifecycleMandate: unknown;
  readonly trust: { readonly bundle: H2ANhiTrustBundleV1; readonly revocations: readonly H2AMandateRevocation[] };
  readonly clients: readonly EnrolledClientV1[];
  readonly content?: ContentAuthorizationV1;
}

export interface EnrolmentRegistryV1 {
  readonly schemaVersion: typeof ENROLMENT_SCHEMA;
  readonly workspaces: readonly EnrolledWorkspaceV1[];
}

export class MemoryEnrolmentInvalidError extends Error {
  readonly code = 'memory-enrolment-invalid' as const;
  constructor() {
    super('the memory enrolment file is not valid');
    this.name = 'MemoryEnrolmentInvalidError';
  }
}

const CLI_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const isMemoryCliId = (value: unknown): value is MemoryCli => typeof value === 'string' && CLI_ID.test(value);

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const isInstant = (value: unknown): boolean => isText(value) && Number.isFinite(Date.parse(value));
const all = (value: unknown, check: (item: Record<string, unknown>) => boolean): boolean =>
  Array.isArray(value) && value.every((item) => isRecord(item) && check(item));

const isClient = (client: Record<string, unknown>): boolean => isMemoryCliId(client.cli) && isText(client.kid)
  && isText(client.tokenSha256) && /^[0-9a-f]{64}$/.test(client.tokenSha256) && isRecord(client.mandate)
  && isInstant(client.issuedAt) && isInstant(client.expiresAt) && (client.revokedAt === undefined || isInstant(client.revokedAt));
const isWorkspace = (entry: Record<string, unknown>): boolean => isText(entry.workspaceId) && isStateSegment(entry.workspaceId) && isText(entry.root) && isAbsolute(entry.root)
  && Number.isSafeInteger(entry.retentionDays) && (entry.retentionDays as number) > 0 && (entry.retentionDays as number) <= MAX_RETENTION_DAYS
  && all(entry.decisions, (item) => isText(item.id) && typeof item.enrolled === 'boolean' && isInstant(item.at) && isText(item.reasonRef))
  && isRecord(entry.lifecycleMandate) && isRecord(entry.trust) && isRecord(entry.trust.bundle) && Array.isArray(entry.trust.revocations)
  && all(entry.clients, isClient) && (entry.content === undefined || isRecord(entry.content));

/** A workspace, a folder, a key and a token are named once; a CLI once per workspace. */
const namesEachOnce = (workspaces: readonly EnrolledWorkspaceV1[]): boolean => {
  const clients = workspaces.flatMap((workspace) => workspace.clients);
  return [workspaces.map(({ workspaceId }) => workspaceId), workspaces.map(({ root }) => root), clients.map(({ kid }) => kid),
    clients.map(({ tokenSha256 }) => tokenSha256), ...workspaces.map((workspace) => workspace.clients.map(({ cli }) => cli)),
  ].every((names) => new Set(names).size === names.length);
};

/** The enrolment, empty when there is none. A damaged file is an error, never an empty enrolment. */
export const readEnrolment = (stateDir: string): EnrolmentRegistryV1 => {
  const text = readPrivateFile(stateDir, memoryStatePaths(stateDir).enrolmentFile);
  if (text === null) return { schemaVersion: ENROLMENT_SCHEMA, workspaces: [] };
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new MemoryEnrolmentInvalidError(); }
  if (!isRecord(value) || value.schemaVersion !== ENROLMENT_SCHEMA || !all(value.workspaces, isWorkspace)
    || !namesEachOnce(value.workspaces as unknown as readonly EnrolledWorkspaceV1[])) throw new MemoryEnrolmentInvalidError();
  return value as unknown as EnrolmentRegistryV1;
};

/** Recording is on only when the last decision says so. */
export const isRecording = (workspace: EnrolledWorkspaceV1): boolean => workspace.decisions[workspace.decisions.length - 1]?.enrolled === true;

/** The canonical root of the git worktree that holds `folder`: its nearest ancestor with a `.git`. */
export const worktreeRootOf = (folder: string): string | undefined => {
  if (typeof folder !== 'string' || !isAbsolute(folder)) return undefined;
  try {
    for (let current = realpathSync(folder); ; current = dirname(current)) {
      if (lstatSync(join(current, '.git'), { throwIfNoEntry: false }) !== undefined) return current;
      if (dirname(current) === current) return undefined;
    }
  } catch {
    return undefined;
  }
};

/** The recorded workspace of a start folder. A worktree nested in the enrolled
 * folder, a lane clone for instance, has its own `.git` and is not enrolled. */
export const findRecordedWorkspace = (registry: EnrolmentRegistryV1, startFolder: string): EnrolledWorkspaceV1 | undefined => {
  if (!registry.workspaces.some(isRecording)) return undefined;
  const root = worktreeRootOf(startFolder);
  return registry.workspaces.find((workspace) => workspace.root === root && isRecording(workspace));
};

export type HookAccess =
  | { readonly ok: true; readonly workspaceId: string; readonly token: string }
  | { readonly ok: false; readonly reason: 'memory-enrollment-absent' | 'memory-authority-absent' };

/** Everything a hook needs before it opens a connection. `ok: false` means: open none. */
export const resolveHookAccess = (stateDir: string, cli: MemoryCli, startFolder: string): HookAccess => {
  const workspace = findRecordedWorkspace(readEnrolment(stateDir), startFolder);
  if (workspace === undefined) return { ok: false, reason: 'memory-enrollment-absent' };
  const client = workspace.clients.find((entry) => entry.cli === cli && entry.revokedAt === undefined);
  const token = client === undefined ? null : readPrivateFile(stateDir, memoryStatePaths(stateDir).tokenFile(workspace.workspaceId, cli));
  return token === null ? { ok: false, reason: 'memory-authority-absent' } : { ok: true, workspaceId: workspace.workspaceId, token };
};

export const tokenDigest = (token: string): string => createHash('sha256').update(token, 'utf8').digest('hex');

/** The client a token belongs to, revoked ones included. The comparison takes the same time for every entry. */
export const findTokenOwner = (registry: EnrolmentRegistryV1, token: string):
  { readonly workspace: EnrolledWorkspaceV1; readonly client: EnrolledClientV1 } | undefined => {
  const digest = Buffer.from(tokenDigest(token), 'hex');
  let owner: { readonly workspace: EnrolledWorkspaceV1; readonly client: EnrolledClientV1 } | undefined;
  for (const workspace of registry.workspaces) {
    for (const client of workspace.clients) {
      if (timingSafeEqual(digest, Buffer.from(client.tokenSha256, 'hex'))) owner = { workspace, client };
    }
  }
  return owner;
};
