// The memory of the workstation as a part of one local service. It opens no
// listener, starts no service of its own and keeps no state outside the
// instance: the hosting service calls `registerMemoryHost` once, with its state
// folder, its clock, its transport and its lifecycle.
import { matchSecretRule } from '../live/protected-payload.js';
import type { SessionCallerRefV1 } from '../memory/session-binding.js';
import { createModuleRegistry } from '../modules/registry.js';
import { readerFactsFor } from './content-authorization.js';
import { withDeadline } from './deadline.js';
import { isRecordedMoment, readHookMessage } from './envelope.js';
import {
  DEFAULT_RECALL_TIMEOUT_MS, MAX_BLOCK_BYTES, type MemoryHost, type MemoryHostLifecycle, type MemoryHostOptions, type MemoryHostRequest,
  type MemoryHostStatus, type MemoryHostTransport,
} from './host-contract.js';
import { openWorkspaceJournal, type WorkspaceJournal } from './journal.js';
import { findRecordedWorkspace, findTokenOwner, isRecording, readEnrolment, type EnrolledClientV1, type EnrolledWorkspaceV1 } from './registry.js';
import { NOTHING, OUTCOMES, refusalOf, reply } from './replies.js';
import type { HookReplyV1 } from './wire.js';

export const createMemoryHost = async (options: MemoryHostOptions): Promise<MemoryHost> => {
  const { stateDir } = options;
  const clock = options.clock ?? (() => new Date());
  const journalOptions = { ...options, clock, modules: options.modules ?? createModuleRegistry(),
    screenText: options.screenText ?? ((text: string) => (matchSecretRule(text) === null ? text : null)) };
  const startedAt = clock().toISOString();
  const journals = new Map<string, Promise<WorkspaceJournal>>();
  /** The messages accepted and not answered yet: a stop waits for them, wherever they wait. */
  const accepted = new Set<Promise<HookReplyV1>>();
  const closing = new AbortController();
  let closed = false;

  /** Open once. A failed opening is forgotten, so that a later message tries again. */
  const open = (workspace: EnrolledWorkspaceV1): Promise<WorkspaceJournal> => {
    const known = journals.get(workspace.workspaceId);
    if (known !== undefined) return known;
    const opening = openWorkspaceJournal(workspace, journalOptions);
    journals.set(workspace.workspaceId, opening);
    opening.catch(() => journals.delete(workspace.workspaceId));
    return opening;
  };
  /** A stop reaches the audit of a journal that is open, without waiting for the next start. */
  const settleDecisions = async (workspace: EnrolledWorkspaceV1): Promise<WorkspaceJournal | undefined> => {
    const journal = await journals.get(workspace.workspaceId)?.catch(() => undefined);
    if (!closed) await journal?.inOrder(() => journal.applyDecisions(workspace)).catch(() => undefined);
    return journal;
  };

  const recall = async (journal: WorkspaceJournal, workspace: EnrolledWorkspaceV1, client: EnrolledClientV1, session: SessionCallerRefV1): Promise<HookReplyV1> => {
    if (options.recall === undefined) return reply(NOTHING);
    const { recall: read, recallTimeoutMs = DEFAULT_RECALL_TIMEOUT_MS } = options;
    const unavailable = reply(['degraded', 'memory-recall-unavailable']);
    try {
      const { workspaceId, root, content } = workspace;
      const block = await withDeadline((signal) => read({ service: journal.service, sessionDb: journal.sessionDb, session,
        authority: { carrier: client.mandate }, cli: client.cli, workspace: { workspaceId, root }, signal,
        readerFacts: readerFactsFor(content, workspaceId, client.cli) }), closing.signal, recallTimeoutMs);
      if (block === undefined || block.length === 0) return unavailable;
      // A block that is too long is not cut here: a cut could turn a reference or a header into something else.
      return Buffer.byteLength(block, 'utf8') > MAX_BLOCK_BYTES ? unavailable : reply(NOTHING, block);
    } catch {
      return unavailable;
    }
  };

  const hook = async (token: unknown, value: unknown): Promise<HookReplyV1> => {
    if (closed) return reply(['off', 'memory-service-unavailable']);
    const message = readHookMessage(value);
    if (message === undefined) return reply(['degraded', 'memory-message-invalid']);
    if (typeof token !== 'string' || token.length === 0) return reply(['off', 'memory-authority-absent']);
    const registry = readEnrolment(stateDir);
    const owner = findTokenOwner(registry, token);
    if (owner === undefined || owner.client.cli !== message.cli || owner.client.revokedAt !== undefined) return reply(['off', 'memory-authority-refused']);
    const { workspace, client } = owner;
    if (!isRecording(workspace)) await settleDecisions(workspace);
    if (Date.parse(client.expiresAt) <= clock().getTime()) return reply(['off', 'memory-mandate-expired']);
    if (!isRecording(workspace) || findRecordedWorkspace(registry, message.startFolder) !== workspace) return reply(['off', 'memory-enrollment-absent']);
    const journal = await open(workspace);
    const session: SessionCallerRefV1 = { sessionPseudoId: journal.pseudonyms.session(client.cli, message.sessionId),
      derivedWorktreeId: journal.pseudonyms.worktree(workspace.root) };
    const { moment, text = '' } = message;
    const settled = await journal.inOrder(async () => {
      await journal.applyDecisions(workspace);
      if (isRecordedMoment(moment)) return reply(OUTCOMES[await journal.record({ workspace, client, session, moment, text })]);
      return undefined;
    });
    if (settled !== undefined) return settled;
    // Outside the queue: a slow recall never delays a recording.
    return moment === 'end' ? reply(NOTHING) : recall(journal, workspace, client, session);
  };

  const status = async (): Promise<MemoryHostStatus> => {
    const now = clock().getTime();
    const workspaces = await Promise.all(readEnrolment(stateDir).workspaces.map(async (workspace) => {
      const { workspaceId, retentionDays, content } = workspace;
      const journal = await settleDecisions(workspace);
      return { workspaceId, retentionDays, recording: isRecording(workspace), position: await journal?.position() ?? null,
        clients: workspace.clients.map(({ cli, expiresAt, revokedAt }) => ({ cli, expiresAt,
          access: revokedAt !== undefined ? 'revoked' as const : Date.parse(expiresAt) <= now ? 'expired' as const : 'active' as const,
          receivesText: readerFactsFor(content, workspaceId, cli).readerContentAuthorized,
          recordedSinceStart: journal?.recordedSinceStart(cli) ?? 0 })) };
    }));
    return { pid: process.pid, startedAt, workspaces };
  };

  const close = async (): Promise<void> => {
    closed = true;
    closing.abort();
    await Promise.all(accepted);
    const open = [...journals.values()];
    journals.clear();
    await Promise.all(open.map(async (opening) => (await opening.catch(() => undefined))?.close()));
  };

  // Take the journals now: a second host must refuse at its start, not at its first message.
  try {
    for (const workspace of readEnrolment(stateDir).workspaces) {
      if (!isRecording(workspace)) continue;
      await open(workspace);
      await settleDecisions(workspace); // an expired mandate does not stop the service: messages are refused one by one
    }
  } catch (error) {
    await close();
    throw error;
  }

  return Object.freeze({
    status, close,
    handle: (request: MemoryHostRequest) => {
      if (request.operation === 'status') return status();
      const answer = hook(request.token, request.message).catch((error: unknown) => reply(refusalOf(error)));
      accepted.add(answer);
      return answer.finally(() => accepted.delete(answer));
    },
  });
};

/** Attach the memory to the one local service: its transport carries the calls, its lifecycle closes the journals. */
export const registerMemoryHost = async (
  options: MemoryHostOptions & { readonly transport: MemoryHostTransport; readonly lifecycle: MemoryHostLifecycle },
): Promise<MemoryHost> => {
  const host = await createMemoryHost(options);
  try {
    const unmount = options.transport.mount((request) => host.handle(request));
    options.lifecycle.onStop(async () => {
      try { await unmount(); } finally { await host.close(); }
    });
  } catch (error) {
    await host.close();
    throw error;
  }
  return host;
};
