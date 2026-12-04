import type { Handler } from 'hono';
import type { ClusterMeshRuntimeStore } from '../persistence/ports.js';
import type { ClusterMeshRuntime } from '../runtime/generation.js';
import type { CommandInstructionPort } from '../runtime/registration.js';
import type { SessionTurnAddress, SessionTurnAuthority, SessionTurnEvent, SessionTurnReceipt, SessionTurnResume, SessionTurnSubmit } from '../sessions/turn.js';

export { sessionTurnPaths, sessionTurnPayloadDigest, verifySessionTurnAuthority, type SessionTurnAuthority, type SessionTurnReceipt, type SessionTurnSubmit } from '../sessions/turn.js';
export { sessionTurnJobId } from '../sessions/turn-claim.js';
export { createSessionTurnStream } from '../sessions/turn-stream.js';

export interface SessionTurnRoutePorts {
  authorize(request: Request, turn: SessionTurnAddress): Promise<SessionTurnAuthority | null>;
  submit(turn: SessionTurnSubmit, authority: SessionTurnAuthority): Promise<SessionTurnReceipt | null>;
  stream(turn: SessionTurnResume, authority: SessionTurnAuthority, signal: AbortSignal): AsyncIterable<SessionTurnEvent>;
  cancel(turn: SessionTurnAddress, authority: SessionTurnAuthority): Promise<boolean>;
}

export interface SessionRouteHandlers {
  readonly current: Handler;
  readonly refresh: Handler;
  readonly extensionToken: Handler;
  readonly logout: Handler;
  readonly logoutAll: Handler;
  readonly list: Handler;
}

export interface DeviceRouteHandlers {
  readonly issue: Handler;
  readonly poll: Handler;
  readonly approve: Handler;
}

export interface SessionPathProjection {
  readonly session: string;
  readonly device: string;
  readonly control: string;
}

export interface SessionAuthorSelectionPort {
  ensureAuthor(): Promise<{
    readonly ok: boolean;
    readonly reason?: 'cutover_unavailable' | 'wrong_author';
  }>;
}

export interface SessionTargetStatePort {
  inspect(actuatorRef: string): Promise<'alive' | 'dead' | 'parked' | 'unknown'>;
}

export interface SessionControlPorts {
  readonly runtime: ClusterMeshRuntime;
  readonly store: Pick<
    ClusterMeshRuntimeStore,
    'enqueueCommand' | 'markRegistrationLost' | 'updateCommand'
  >;
  readonly targets: SessionTargetStatePort;
  readonly instructions: CommandInstructionPort;
  readonly author: SessionAuthorSelectionPort;
  readonly now?: () => Date;
}
