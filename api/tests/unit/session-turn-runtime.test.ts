import type { SessionTurnAuthority } from '@sentropic/cluster-mesh';
import { expect, it, vi } from 'vitest';

import {
  configureSessionTurn, SESSION_TURN_DEADLINE_MS, SESSION_TURN_MAX_OUTPUT_BYTES,
  SESSION_TURN_SHELL_TIMEOUT_MS, sessionTurnModel,
} from '../../src/services/chat/session-turn-runtime';

const generationId = 'generation-1';
const [sessionId, workspaceId, tenantId] = [crypto.randomUUID(), 'workspace-1', 'tenant-1'];
const authority: SessionTurnAuthority = {
  tenantId,
  context: { generationId, principal: { principalId: 'actor-1' }, workspace: { workspaceId } },
  binding: { sessionId, workspaceId, tenantId, principalId: 'actor-1', status: 'attached' },
  generation: { generationId, status: 'active' },
  lease: { sessionRef: { sessionId }, generationId, expiresAt: Date.now() + 60_000 },
};
const turn = { sessionId, workspaceId, generationId, turnId: crypto.randomUUID(), task: 'report', payloadDigest: 'a'.repeat(64) };

it('composes the real turn runtime with the deployment allowance and its own limits', async () => {
  const startedAt = Date.now();
  const { limits, ports } = configureSessionTurn(turn, authority, { budgetMicros: 1_234 });

  expect(limits.budgetMicros).toBe(1_234);
  expect(limits.shellTimeoutMs).toBe(SESSION_TURN_SHELL_TIMEOUT_MS);
  expect(limits.maxOutputBytes).toBe(SESSION_TURN_MAX_OUTPUT_BYTES);
  expect(limits.deadlineAt - startedAt).toBeGreaterThanOrEqual(SESSION_TURN_DEADLINE_MS);
  expect(typeof ports.model.generate).toBe('function');
});

it('reads a bounded session transcript as the turn view', async () => {
  const { ports } = configureSessionTurn(turn, authority, { budgetMicros: 10 });
  const view = await ports.memory.read(new AbortController().signal);

  expect(JSON.parse(view)).toEqual({ messages: [], sessionId });
});

it('keeps the pilot shell default-deny', async () => {
  const { ports } = configureSessionTurn(turn, authority, { budgetMicros: 10 });

  await expect(ports.shell.execute('ls', 1_000, new AbortController().signal))
    .rejects.toThrow('session_turn_shell_refused');
});

it('resolves the turn model from deployment configuration only', () => {
  const configured = sessionTurnModel();
  vi.stubEnv('SESSION_TURN_MODEL', 'muse-pilot-1');
  try {
    expect(sessionTurnModel()).toBe('muse-pilot-1');
  } finally {
    vi.unstubAllEnvs();
  }
  expect(sessionTurnModel()).toBe(configured);
});
