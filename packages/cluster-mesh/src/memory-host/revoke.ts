// The acts that close the memory: revoke one CLI, or stop the recording. They
// only remove access, so they need no code. This module also holds the one way
// to change the enrolment file, under a lock.
import { randomUUID } from 'node:crypto';
import { withLockSync } from '../workstation/shared/locks.js';
import { authorizeContent, authorizedReaders } from './content-authorization.js';
import { ownerSpiffeId } from './credentials.js';
import { memoryStatePaths, removePrivateFile, writePrivateFile } from './paths.js';
import { ENROLMENT_SCHEMA, isRecording, readEnrolment, worktreeRootOf, type EnrolledWorkspaceV1, type RecordingDecisionV1 } from './registry.js';
import type { MemoryCli } from './wire.js';

export interface OwnerActDeps {
  readonly stateDir: string;
  readonly clock?: () => Date;
}
export type OwnerActOutcome =
  | { readonly ok: true; readonly workspaceId: string }
  | { readonly ok: false; readonly reason: 'workspace-not-enrolled' | 'cli-not-enrolled' };

export const nowOf = (deps: OwnerActDeps): Date => (deps.clock ?? (() => new Date()))();

export const updateWorkspace = <T>(deps: OwnerActDeps, root: string | undefined, change: (current: EnrolledWorkspaceV1 | undefined) =>
  { readonly next?: EnrolledWorkspaceV1; readonly result: T; readonly after?: () => void }): T => {
  const paths = memoryStatePaths(deps.stateDir);
  return withLockSync(paths.lockFile, () => {
    const registry = readEnrolment(deps.stateDir);
    const current = registry.workspaces.find((workspace) => workspace.root === root);
    const { next, result, after } = change(current);
    if (next !== undefined) {
      const workspaces = [...registry.workspaces.filter((workspace) => workspace.workspaceId !== next.workspaceId), next];
      writePrivateFile(deps.stateDir, paths.enrolmentFile, `${JSON.stringify({ schemaVersion: ENROLMENT_SCHEMA, workspaces }, null, 2)}\n`);
    }
    after?.();
    return result;
  });
};

export const newDecision = (enrolled: boolean, at: string, reasonRef: string): RecordingDecisionV1 =>
  ({ id: `recording-${randomUUID()}`, enrolled, at, reasonRef });

const revocation = (kid: string, now: Date) => ({ spiffe_id: ownerSpiffeId(), kid, revocation_epoch: Math.floor(now.getTime() / 1000) });

const enrolledRoot = (deps: OwnerActDeps, workspace: string | undefined): string | undefined => {
  const { workspaces } = readEnrolment(deps.stateDir);
  return workspace === undefined ? (workspaces.length === 1 ? workspaces[0]!.root : undefined)
    : workspaces.find(({ root, workspaceId }) => workspaceId === workspace || root === worktreeRootOf(workspace))?.root;
};

/** Withdraw the access of one CLI at once; the others keep theirs. The workspace may be left out when only one is enrolled. */
export const revokeClient = (input: { readonly cli: MemoryCli; readonly workspace?: string }, deps: OwnerActDeps): OwnerActOutcome => {
  const root = enrolledRoot(deps, input.workspace);
  if (root === undefined) return { ok: false, reason: 'workspace-not-enrolled' };
  return updateWorkspace<OwnerActOutcome>(deps, root, (current) => {
    const client = current?.clients.find(({ cli }) => cli === input.cli);
    if (current === undefined || client === undefined) return { result: { ok: false, reason: 'cli-not-enrolled' } };
    const now = nowOf(deps);
    const { content: _closed, ...rest } = current;
    const readers = authorizedReaders(current.content, current.workspaceId).filter(({ cli }) => cli !== input.cli);
    const next: EnrolledWorkspaceV1 = client.revokedAt !== undefined ? current : { ...rest,
      clients: current.clients.map((entry) => (entry === client ? { ...entry, revokedAt: now.toISOString() } : entry)),
      trust: { ...current.trust, revocations: [...current.trust.revocations, revocation(client.kid, now)] },
      ...(readers.length === 0 ? {} : { content: authorizeContent(current.workspaceId, readers) }) };
    return { next, result: { ok: true, workspaceId: current.workspaceId },
      after: () => removePrivateFile(deps.stateDir, memoryStatePaths(deps.stateDir).tokenFile(current.workspaceId, input.cli)) };
  });
};

/** Stop recording and recalling at once. The decision stays in the enrolment and reaches the audit of the journal. */
export const disableWorkspace = (input: { readonly workspace?: string }, deps: OwnerActDeps): OwnerActOutcome => {
  const root = enrolledRoot(deps, input.workspace);
  if (root === undefined) return { ok: false, reason: 'workspace-not-enrolled' };
  return updateWorkspace<OwnerActOutcome>(deps, root, (current) => {
    if (current === undefined) return { result: { ok: false, reason: 'workspace-not-enrolled' } };
    const at = nowOf(deps).toISOString();
    return { result: { ok: true, workspaceId: current.workspaceId },
      ...(isRecording(current) ? { next: { ...current, decisions: [...current.decisions, newDecision(false, at, 'operator:disable')] } } : {}) };
  });
};
