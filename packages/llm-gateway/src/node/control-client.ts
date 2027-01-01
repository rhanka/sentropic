/**
 * Authenticated control client (L1, spec 6.1/6.2).
 *
 * Published `@sentropic/llm-gateway/node/control-client` surface:
 * `createGatewayControlClient({ controlSocket })` in production; tests and
 * the in-process SDK pass a bound transport directly. Receipt import/revoke
 * and qualification operations arrive in L4 on this same client.
 */
import type { GatewayAccountControl } from './host-types.js';
import type { ControlTransport } from './control-server.js';
import { lstat, open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname } from 'node:path';
import { createSocketControlTransport } from './socket-control-transport.js';
import type {
  AcquireSessionInput,
  IssuedSession,
  MigrateSessionPolicyInput,
  StoredReceipt,
} from '../session-service.js';
import type { TurnCaptureRecord } from '../ports/capture-vault.js';

export interface GatewayControlClient extends Required<GatewayAccountControl> {
  acquireSession(input: AcquireSessionInput): Promise<IssuedSession>;
  migrateSessionPolicy(
    input: MigrateSessionPolicyInput,
  ): Promise<{ sessionRef: string; expiresAt: string; policyRevision: string; receiptId: string }>;
  revokeSession(input: { ownerScopeRef: string; sessionRef: string }): Promise<{ revoked: boolean }>;
  listSessions(input: { ownerScopeRef: string }): Promise<
    {
      sessionRef: string;
      workspaceRef: string;
      clientSessionRef: string;
      expiresAt: string;
      revoked: boolean;
      policyRevision: string;
    }[]
  >;
  readReceipt(input: { ownerScopeRef: string; receiptId: string }): Promise<StoredReceipt>;
  readTurnCapture(input: { ownerScopeRef: string; captureId: string }): Promise<TurnCaptureRecord>;
}

async function socketToken(path: string): Promise<string> {
  const parent = await lstat(dirname(path));
  const socket = await lstat(path);
  const uid = process.getuid?.();
  if (!parent.isDirectory() || parent.uid !== uid || (parent.mode & 0o7777) !== 0o700
    || !socket.isSocket() || socket.uid !== uid || socket.nlink !== 1 || (socket.mode & 0o7777) !== 0o600) {
    throw new Error('Private gateway control socket required');
  }
  const file = await open(`${path}.auth`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.uid !== uid || info.nlink !== 1 || (info.mode & 0o7777) !== 0o600 || info.size > 256) {
      throw new Error('Private gateway authenticator required');
    }
    return await file.readFile('utf8');
  } finally { await file.close(); }
}

export const createGatewayControlClient = (options: {
  transport?: ControlTransport;
  token?: string;
  controlSocket?: string;
  timeoutMs?: number;
}): GatewayControlClient => {
  if (!options.transport && !options.controlSocket) throw new Error('private controlSocket or trusted transport required');
  const transport = options.transport ?? createSocketControlTransport(options.controlSocket!, options.timeoutMs);
  const call = async <T>(op: string, args: unknown, signal?: AbortSignal): Promise<T> => {
    const token = options.controlSocket && !options.transport ? await socketToken(options.controlSocket) : options.token;
    signal?.throwIfAborted();
    return (await transport.invoke(op, args, options.token ?? token ?? '', signal)) as T;
  };
  return {
    importMistralKey: (apiKey, expiresAt, signal) => call('importMistralKey', { apiKey, expiresAt }, signal),
    removeMistralKey: () => call('removeMistralKey', {}),
    listAccounts: () => call('listAccounts', {}),
    acquireSession: (input) => call('acquireSession', input),
    migrateSessionPolicy: (input) => call('migrateSessionPolicy', input),
    revokeSession: (input) => call('revokeSession', input),
    listSessions: (input) => call('listSessions', input),
    readReceipt: (input) => call('readReceipt', input),
    readTurnCapture: (input) => call('readTurnCapture', input),
  };
};
