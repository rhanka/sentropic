import type { Approver, Hand, HandResult, LineKind, Loop, MemoryClient, ModelAccess, ModelRow, Screen, Session,
  TurnEnd } from '../types.js';
import { dressed, forAgent, signatures, systemText, tokens, type CreateAgent } from './agent.js';
import { createCalls, failure } from './calls.js';
import { askModel, explain } from './gateway.js';
import { masked } from './mask.js';

export interface LoopOptions {
  createAgent: CreateAgent;
  session: Session;
  model: ModelRow;
  access: ModelAccess;
  hands: readonly Hand[];
  approver: Approver;
  screen: Screen;
  memory?: MemoryClient;
  /** Project instructions of a trusted folder. */
  instructions?: string;
  fetch?: typeof fetch;
  limits?: { maxTokens?: number; maxRounds?: number; callTimeoutMs?: number; stopMs?: number };
}
