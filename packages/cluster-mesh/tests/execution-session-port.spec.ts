import { describe, expect, it, vi } from 'vitest';
import {
  isExecutionSessionGenerationError,
  withExecutionSessionGenerationGuard,
  type StoredExecutionSessionV1,
} from '../src/persistence/ports.js';

const valid = (): StoredExecutionSessionV1 => ({
  schemaVersion: 1, sessionId: 'sess-1', tenantId: 'ten-1', repositoryId: 'repo-1',
  workspaceId: 'ws-1', laneId: 'lane-1', agentInstanceId: 'agent-1',
  generationId: 'gen-1', executionGeneration: 1, podUid: 'pod-1',
  registrationId: 'reg-1', ptyIncarnation: 'pty-1', providerAccountId: 'acct-1',
  providerConversationId: 'conv-1', status: 'active',
});

describe('execution session persistence port', () => {
  it('refuses missing or invalid generation bindings without calling store', async () => {
    const createSession = vi.fn(async (s: StoredExecutionSessionV1) => s);
    const port = withExecutionSessionGenerationGuard({ createSession, findSession: vi.fn(async () => null) });
    for (const bad of [
      { ...valid(), generationId: '  ' },
      { ...valid(), executionGeneration: 0 },
      { ...valid(), schemaVersion: 2 as unknown as 1 },
    ]) {
      const err = await port.createSession(bad).catch((e: unknown) => e);
      expect(isExecutionSessionGenerationError(err)).toBe(true);
      expect(err).toMatchObject({ code: 'execution_session_generation_required' });
    }
    expect(createSession).not.toHaveBeenCalled();
  });

  it('accepts a valid StoredExecutionSessionV1 and delegates to the store', async () => {
    const session = valid();
    const port = withExecutionSessionGenerationGuard({
      createSession: vi.fn(async (s) => s),
      findSession: vi.fn(async (id) => (id === session.sessionId ? session : null)),
    });
    await expect(port.createSession(session)).resolves.toEqual(session);
    await expect(port.findSession('sess-1')).resolves.toEqual(session);
  });
});
