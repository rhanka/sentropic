import { describe, expect, it, vi } from 'vitest';
import {
  isExecutionSessionGenerationError,
  withExecutionSessionGenerationGuard,
  type CreateStoredExecutionSessionV1, type StoredExecutionSessionV1,
} from '../src/persistence/ports.js';

const valid = (): CreateStoredExecutionSessionV1 => ({
  schemaVersion: 1, sessionId: 'sess-1', tenantId: 'ten-1', repositoryId: 'repo-1',
  workspaceId: 'ws-1', laneId: 'lane-1', principalId: 'prin-1', agentInstanceId: 'agent-1',
  generationId: 'gen-1', executionGeneration: 1, podUid: 'pod-1',
  registrationId: 'reg-1', ptyIncarnation: 'pty-1', providerAccountId: 'acct-1',
  providerConversationId: 'conv-1', status: 'active',
});

describe('execution session persistence port', () => {
  it('refuses missing or invalid generation and principal bindings without calling store', async () => {
    const createSession = vi.fn(async (s: CreateStoredExecutionSessionV1): Promise<StoredExecutionSessionV1> => ({ ...s, transitionRevision: '0' }));
    const port = withExecutionSessionGenerationGuard({ createSession, findSession: vi.fn(async () => null) });
    const cases: Array<[CreateStoredExecutionSessionV1, string]> = [
      [{ ...valid(), generationId: undefined as unknown as string }, 'missing_generation_id'],
      [{ ...valid(), generationId: '' }, 'missing_generation_id'],
      [{ ...valid(), generationId: '  ' }, 'missing_generation_id'],
      [{ ...valid(), principalId: undefined as unknown as string }, 'missing_principal_id'],
      [{ ...valid(), principalId: '' }, 'missing_principal_id'],
      [{ ...valid(), principalId: '  ' }, 'missing_principal_id'],
      [{ ...valid(), executionGeneration: 0 }, 'invalid_execution_generation'],
      [{ ...valid(), executionGeneration: -1 }, 'invalid_execution_generation'],
      [{ ...valid(), executionGeneration: 1.5 }, 'invalid_execution_generation'],
      [{ ...valid(), executionGeneration: Number.NaN }, 'invalid_execution_generation'],
      [{ ...valid(), executionGeneration: 2_147_483_648 }, 'invalid_execution_generation'],
      [{ ...valid(), schemaVersion: 2 as unknown as 1 }, 'invalid_schema_version'],
    ];
    for (const [bad, reason] of cases) {
      const err = await port.createSession(bad).catch((e: unknown) => e);
      expect(isExecutionSessionGenerationError(err)).toBe(true);
      expect(err).toMatchObject({ code: 'execution_session_generation_required', reason });
    }
    expect(createSession).not.toHaveBeenCalled();
  });

  it('accepts a valid StoredExecutionSessionV1 and delegates to the store', async () => {
    const session: StoredExecutionSessionV1 = { ...valid(), transitionRevision: '0' };
    const port = withExecutionSessionGenerationGuard({
      createSession: vi.fn(async (s) => s),
      findSession: vi.fn(async (id) => (id === session.sessionId ? session : null)),
    });
    await expect(port.createSession(session)).resolves.toEqual(session);
    await expect(port.findSession('sess-1')).resolves.toEqual(session);
    await expect(port.findSession('missing')).resolves.toBeNull();
  });
});
