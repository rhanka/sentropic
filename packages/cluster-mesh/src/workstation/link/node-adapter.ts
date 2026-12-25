/**
 * Node-role adapter over `@sentropic/cluster-mesh/trunk`'s `createTrunkLinkOwner`.
 *
 * Strictly owns NO second sequence counter, catalogue reducer, or lifecycle
 * state machine: every inbound/outbound record, generation transition, credit
 * grant, and deadline expiry flows through `createTrunkLinkOwner({ role: 'node' })`.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readRemoteControlKillFlag, readRemoteControlServingState } from '../consent/stop-state.js';
import {
  createTrunkLinkOwner,
  type TrunkAttachmentScope,
  type TrunkInboundResult,
  type TrunkLinkCapability,
  type TrunkLinkOwner,
  type TrunkLinkPhase,
  type TrunkLinkTermination,
  type TrunkOutboundResult,
  type TrunkTransport,
} from '../../trunk/index.js';

export type TrunkLinkTerminationCause =
  | 'stopped'
  | 'revoked'
  | 'superseded'
  | 'kill'
  | 'bye'
  | 'deadline'
  | 'protocol-error'
  | 'transport-closed';

export interface TrunkLinkStatus {
  readonly version: 1;
  readonly state: 'connecting' | 'handshaking' | 'syncing' | 'active' | 'stopped' | 'terminated';
  readonly phase: TrunkLinkPhase;
  readonly generation: number;
  readonly nodeId: string;
  readonly meshId: string;
  readonly tenantId: string;
  readonly enrolmentRef: string;
  readonly updatedAt: number;
  readonly reason?: string;
}

export interface WorkstationLinkConnection {
  send(record: Record<string, unknown>): void | Promise<void>;
  close(code?: number, reason?: string): void;
}

export interface WorkstationLinkHandlers {
  readonly onRecord: (record: unknown) => void;
  readonly onClose: (reason?: string) => void;
}

export interface WorkstationLinkConnector {
  connect(handlers: WorkstationLinkHandlers): Promise<WorkstationLinkConnection>;
}

export interface WorkstationLinkOptions {
  readonly attachment: TrunkAttachmentScope;
  readonly nodeId: string;
  /** When configured, also respect this root's kill and serving decisions on every dial. */
  readonly statusRootDir?: string;
  readonly connector?: WorkstationLinkConnector;
  readonly now?: () => number;
  readonly deadlineMs?: number;
  readonly onInboundEmitted?: (records: readonly Record<string, unknown>[]) => void;
  readonly onStatusChange?: (status: TrunkLinkStatus) => void;
  readonly onTerminated?: (termination: TrunkLinkTermination | null, cause: TrunkLinkTerminationCause) => void;
}

export interface WorkstationLinkAdapter {
  readonly owner: TrunkLinkOwner;
  readonly nodeId: string;
  status(): TrunkLinkStatus;
  connect(): Promise<WorkstationLinkStatusSnapshot>;
  reconnect(): Promise<WorkstationLinkStatusSnapshot>;
  dispatchInbound(record: unknown): TrunkInboundResult;
  dispatchOutbound(purpose: string, candidate: unknown, channel?: number): TrunkOutboundResult;
  flushOutbound(): Promise<number>;
  expireIfDue(expected: { readonly generation: number; readonly syncGeneration: number | null }): boolean;
  terminate(code: string, cause?: TrunkLinkTerminationCause): void;
  stop(reason?: string): void;
}

export interface WorkstationLinkStatusSnapshot {
  readonly generation: number;
  readonly phase: TrunkLinkPhase;
  readonly transport: TrunkTransport;
}

const LINK_STATUS_FILENAME = 'link-status.json';

// A transport failure permits a new generation. A stop ends this adapter.
function stopCause(code: string): TrunkLinkTerminationCause | undefined {
  switch (code) {
    case 'kill': case 'revoked': case 'superseded': case 'bye': case 'stopped': return code;
    case 'killed': return 'kill';
    case 'hard-expired': case 'enrolment-refresh-expired': return 'stopped';
  }
}

export function linkStatusFilePath(root: string): string {
  return join(root, 'remote-control', LINK_STATUS_FILENAME);
}

export function readLinkStatusFile(
  root: string,
  options?: { readonly timeoutMs?: number },
): TrunkLinkStatus | undefined {
  const path = linkStatusFilePath(root);
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as TrunkLinkStatus;
    if (parsed.version !== 1 || typeof parsed.updatedAt !== 'number') return undefined;
    if (options?.timeoutMs !== undefined && Date.now() - parsed.updatedAt > options.timeoutMs) {
      return undefined;
    }
    return parsed;
  } catch {
    return undefined;
  }
}

export function writeLinkStatusFile(root: string, status: TrunkLinkStatus): string {
  const path = linkStatusFilePath(root);
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(status, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  return path;
}

function phaseToState(phase: TrunkLinkPhase, stopped: boolean): TrunkLinkStatus['state'] {
  if (stopped) return 'stopped';
  if (phase === 'HANDSHAKING') return 'handshaking';
  if (phase === 'INITIAL_SYNC' || phase === 'REFRESHING') return 'syncing';
  if (phase === 'ACTIVE') return 'active';
  return 'terminated';
}

export function createWorkstationLink(options: WorkstationLinkOptions): WorkstationLinkAdapter {
  const now = options.now ?? (() => Date.now());
  const owner = createTrunkLinkOwner({
    attachment: options.attachment,
    authorizedNodes: [options.nodeId],
    role: 'node',
    now,
    deadlineMs: options.deadlineMs,
  });

  let connection: WorkstationLinkConnection | null = null;
  let stopped = false;
  let lastReason: string | undefined;
  let capabilityCache: { transport: TrunkTransport; caps: Map<string, TrunkLinkCapability> } = {
    transport: owner.transport(),
    caps: new Map(),
  };

  const getCapability = (purpose: string, channel?: number): TrunkLinkCapability => {
    const transport = owner.transport();
    if (capabilityCache.transport !== transport) {
      capabilityCache = { transport, caps: new Map() };
    }
    const key = channel === undefined ? purpose : `${purpose}:${channel}`;
    const existing = capabilityCache.caps.get(key);
    if (existing) return existing;
    const cap = owner.issueCapability({
      purpose,
      direction: 'node-to-app',
      transport,
      ...(channel !== undefined ? { channel } : {}),
    });
    capabilityCache.caps.set(key, cap);
    return cap;
  };

  const snapshotStatus = (): TrunkLinkStatus => {
    const phase = owner.phase();
    const termination = owner.termination();
    const status: TrunkLinkStatus = {
      version: 1,
      state: phaseToState(phase, stopped),
      phase,
      generation: owner.generation(),
      nodeId: options.nodeId,
      meshId: options.attachment.meshId,
      tenantId: options.attachment.tenantId,
      enrolmentRef: options.attachment.enrolmentRef,
      updatedAt: now(),
      ...(termination?.code ?? lastReason ? { reason: termination?.code ?? lastReason } : {}),
    };
    return status;
  };

  const publishStatus = (): TrunkLinkStatus => {
    const status = snapshotStatus();
    if (options.statusRootDir) writeLinkStatusFile(options.statusRootDir, status);
    options.onStatusChange?.(status);
    return status;
  };

  const terminate = (code: string, cause: TrunkLinkTerminationCause = 'protocol-error'): void => {
    if (stopped) return;
    if (stopCause(cause) || stopCause(code)) stopped = true;
    lastReason = code;
    owner.terminate(code, { lifecycleToken: owner.lifecycleToken() });
    connection?.close(1000, code);
    connection = null;
    publishStatus();
    options.onTerminated?.(owner.termination(), cause);
  };

  const blocked = (): boolean => {
    if (stopped) return true;
    const root = options.statusRootDir;
    const end = owner.termination();
    const cause = end && stopCause(end.code);
    if (end && cause) terminate(end.code, cause);
    else if (root && readRemoteControlKillFlag(root).kill) terminate('killed', 'kill');
    else if (root && !readRemoteControlServingState(root).serving) terminate('off', 'stopped');
    return stopped;
  };

  const snapshot = (): WorkstationLinkStatusSnapshot => ({
    generation: owner.generation(), phase: owner.phase(), transport: owner.transport(),
  });

  const openConnection = async (): Promise<WorkstationLinkStatusSnapshot> => {
    if (blocked()) return snapshot();
    lastReason = undefined;
    if (options.connector) {
      const transport = owner.transport();
      const opened = await options.connector.connect({
        onRecord: (record) => {
          if (transport !== owner.transport() || stopped) return;
          const result = dispatchInbound(record);
          if (result.ok && result.emitted.length > 0) {
            options.onInboundEmitted?.(result.emitted);
          }
        },
        onClose: (reason) => {
          if (transport !== owner.transport() || stopped) return;
          lastReason = reason ?? 'transport-closed';
          connection = null;
          if (!owner.termination()) {
            publishStatus();
            options.onTerminated?.(owner.termination(), 'transport-closed');
          }
        },
      });
      if (transport !== owner.transport() || blocked()) {
        opened.close(1000, 'stopped');
        return snapshot();
      }
      connection = opened;
    }
    publishStatus();
    return snapshot();
  };

  const dispatchInbound = (record: unknown): TrunkInboundResult => {
    const result = owner.dispatchInbound(owner.transport(), record);
    if (!result.ok && result.terminated) {
      if (blocked()) return result;
      lastReason = result.code;
      publishStatus();
      options.onTerminated?.(owner.termination(), 'protocol-error');
    } else if (result.ok) {
      publishStatus();
    }
    return result;
  };

  const dispatchOutbound = (purpose: string, candidate: unknown, channel?: number): TrunkOutboundResult => {
    const cap = getCapability(purpose, channel);
    return owner.dispatchOutbound(cap, candidate);
  };

  const flushOutbound = async (): Promise<number> => {
    if (!connection) return 0;
    const transport = owner.transport();
    let sent = 0;
    while (true) {
      const pending = owner.admittedOutbound();
      if (pending.length === 0) break;
      const head = pending[0]!;
      try {
        await connection.send(head);
        if (!owner.settleOutbound(transport, head, true)) break;
        sent += 1;
      } catch {
        owner.settleOutbound(transport, head, false);
        break;
      }
    }
    return sent;
  };

  return {
    owner,
    nodeId: options.nodeId,
    status: snapshotStatus,
    connect: openConnection,
    reconnect: async () => {
      if (blocked()) return snapshot();
      if (connection) {
        connection.close(1000, 'reconnect');
        connection = null;
        if (blocked()) return snapshot();
      }
      const nextGen = owner.generation() + 1;
      owner.beginGeneration(nextGen, owner.lifecycleToken());
      capabilityCache = { transport: owner.transport(), caps: new Map() };
      return openConnection();
    },
    dispatchInbound,
    dispatchOutbound,
    flushOutbound,
    expireIfDue: (expected) => {
      const expired = owner.expireIfDue(expected);
      if (expired) {
        lastReason = 'deadline';
        publishStatus();
        options.onTerminated?.(owner.termination(), 'deadline');
      }
      return expired;
    },
    terminate,
    stop: (reason = 'stopped') => terminate(reason, 'stopped'),
  };
}
