/**
 * The production execution host for the `stp` turn surface: the model port over the same application
 * gateway the product `/gw` namespace serves, the session transcript view, the default-deny shell and
 * the per-turn limits. The host wiring composes it once per turn; nothing here is request-derived
 * except the already-authorized turn address and its authority.
 */
import type { SessionTurnPorts, SessionTurnRunLimits } from '@sentropic/chat-core';
import type { SessionTurnAuthority, SessionTurnSubmit } from '@sentropic/cluster-mesh';
import type { CallerAuthPort, CostContext, GatewayConfig } from '@sentropic/llm-gateway';

import { env } from '../../config/env';
import { db, pool } from '../../db/client';
import { createBudgetAdmission } from '../llm-metering/budget-admission';
import { createRouteSettlement } from '../llm-metering/route-settlement';
import { createApplicationGatewayRoutePlane } from '../llm-runtime/gateway-route-plane';
import { createCmAuthResolver, createCmDispatchPort, createCmPoolPort } from '../llm-runtime/gateway-cm-ports';
import { createSessionTurnModel } from './session-turn-model';

/** A turn stops at its own deadline; the shell gets a shorter leash and a bounded output. */
export const SESSION_TURN_DEADLINE_MS = 600_000;
export const SESSION_TURN_SHELL_TIMEOUT_MS = 60_000;
export const SESSION_TURN_MAX_OUTPUT_BYTES = 64_000;
/** Reserved output ceiling of one attempt, the Claude-code default the gateway uses. */
export const SESSION_TURN_OUTPUT_TOKENS = 4_096;
/** The transcript a turn may read: the most recent messages, never the whole session. */
export const SESSION_TURN_VIEW_MESSAGES = 20;
export const SESSION_TURN_VIEW_MESSAGE_CHARS = 2_000;

/** The model the turn runs, resolved once per process from trusted deployment configuration. */
export const sessionTurnModel = (): string => process.env.SESSION_TURN_MODEL ?? env.OPENAI_MODEL;

type SessionTurnGateway = {
  readonly config: GatewayConfig;
  readonly routePlanner: ReturnType<typeof createApplicationGatewayRoutePlane>['planner'];
  readonly metering: ReturnType<typeof createRouteSettlement>;
  readonly budget: { port: ReturnType<typeof createBudgetAdmission>; defaultOutputTokens: number };
};

// The caller is the authorized turn itself, never a request field: the model port pins the cost
// context before dispatch, so this verifier never runs. It exists because `GatewayConfig` requires it.
const pinnedCaller: CallerAuthPort = {
  verify: async () => ({ ok: false as const, reason: 'session turn caller is pinned by the host' }),
};

let gateway: SessionTurnGateway | undefined;

/** One gateway composition per process, over the same admission, settlement and routing the `/gw` host uses. */
const turnGateway = (): SessionTurnGateway => {
  gateway ??= {
    budget: {
      port: createBudgetAdmission({ database: db, ownerRef: 'product-api:session-turn' }),
      defaultOutputTokens: SESSION_TURN_OUTPUT_TOKENS,
    },
    config: {
      mode: 'personal-passthrough',
      crossUserPoolEnabled: false,
      callerAuth: pinnedCaller,
      pool: createCmPoolPort(),
      authResolver: createCmAuthResolver(),
      dispatch: createCmDispatchPort(),
    },
    metering: createRouteSettlement({ database: db }),
    routePlanner: createApplicationGatewayRoutePlane().planner,
  };
  return gateway;
};

/** The session transcript view, bounded by message count and by characters. */
const transcriptView = async (sessionId: string, signal: AbortSignal): Promise<string> => {
  signal.throwIfAborted();
  const { rows } = await pool.query<{ role: string; content: string | null }>(
    `SELECT role, content FROM chat_messages WHERE session_id = $1 AND content IS NOT NULL
     ORDER BY sequence DESC LIMIT $2`, [sessionId, SESSION_TURN_VIEW_MESSAGES],
  );
  return JSON.stringify({
    messages: rows.reverse().map(({ role, content }) => ({
      content: (content ?? '').slice(0, SESSION_TURN_VIEW_MESSAGE_CHARS),
      role,
    })),
    sessionId,
  });
};

/**
 * The pilot shell is default-deny: this branch ships no sandboxed command executor, so a turn may
 * read its transcript and answer, and a tool call is refused instead of running on the host.
 */
const defaultDenyShell: SessionTurnPorts['shell'] = {
  execute: async () => {
    throw new Error('session_turn_shell_refused');
  },
};

/**
 * One turn's execution ports and limits. The allowance is the deployment cap resolved by the
 * composition root, so a client can never raise its own ceiling.
 */
export const configureSessionTurn = (
  turn: SessionTurnSubmit,
  authority: SessionTurnAuthority,
  allowance: { readonly budgetMicros: number },
): { ports: Omit<SessionTurnPorts, 'events'>; limits: SessionTurnRunLimits } => {
  const cost: CostContext = {
    callSite: '/api/v1/auth/session/turn/v1',
    correlationId: turn.turnId,
    principalId: authority.context.principal.principalId,
    source: 'session-turn',
    tenantId: authority.tenantId,
    workspaceId: turn.workspaceId,
  };
  return {
    limits: {
      budgetMicros: allowance.budgetMicros,
      deadlineAt: Date.now() + SESSION_TURN_DEADLINE_MS,
      maxOutputBytes: SESSION_TURN_MAX_OUTPUT_BYTES,
      shellTimeoutMs: SESSION_TURN_SHELL_TIMEOUT_MS,
    },
    ports: {
      memory: { read: signal => transcriptView(turn.sessionId, signal) },
      model: createSessionTurnModel(sessionTurnModel(), turnGateway(), cost, allowance),
      shell: defaultDenyShell,
    },
  };
};
