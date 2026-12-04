import { createHash } from 'node:crypto';
import type { SessionTurnAddress } from './turn.js';

export function sessionTurnJobId(tenantId: string, turn: SessionTurnAddress): string {
  const identity = JSON.stringify([tenantId, turn.workspaceId, turn.sessionId, turn.turnId]);
  return 'session-turn:' + createHash('sha256').update(identity).digest('hex');
}
