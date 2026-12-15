import { sessionTurnJobId, type SessionTurnAuthority } from '@sentropic/cluster-mesh';
import { expect, it, vi } from 'vitest';
import { createSessionTurnHost } from '../../src/services/chat/session-turn-host';

const generationId = 'generation-1';
const [sessionId, workspaceId, turnId] = ['session-1', 'workspace-1', 'turn-1'];
const turn = { sessionId, workspaceId, generationId, turnId };
const authority: SessionTurnAuthority = {
  tenantId: 'tenant-1',
  context: { generationId, principal: { principalId: 'actor-1' }, workspace: { workspaceId } },
  binding: { sessionId, workspaceId, tenantId: 'tenant-1', principalId: 'actor-1', status: 'attached' },
  generation: { generationId, status: 'active' },
  lease: { sessionRef: { sessionId }, generationId, expiresAt: Date.now() + 60_000 },
};

// The turn row is the only host knowledge the pre-stream answer needs: its absence is `404`.
const dispatch = (rows: Map<string, string>) => {
  const query = vi.fn(async (_sql: string, parameters: unknown[]) => {
    const stored = rows.get(String(parameters[0]));
    return { rows: stored === undefined ? [] : [{ generation_id: stored }], rowCount: stored === undefined ? 0 : 1 };
  });
  const configure = vi.fn(() => { throw new Error('preflight must never compose turn ports'); });
  return { configure, host: createSessionTurnHost({ query } as never, async () => authority, configure) };
};

it('answers ownership and generation presence before the event stream opens', async () => {
  const rows = new Map<string, string>();
  const { configure, host } = dispatch(rows);
  const id = sessionTurnJobId(authority.tenantId, turn);

  expect(await host.preflight(turn, authority)).toEqual({ status: 404, error: 'session_turn_stream_unavailable' });
  rows.set(id, 'generation-0');
  expect(await host.preflight(turn, authority)).toEqual({ status: 403, error: 'session_turn_authority_refused' });
  rows.set(id, generationId);
  expect(await host.preflight(turn, authority)).toBeNull();
  // A proof that no longer verifies is refused before the queue row is even consulted.
  expect(await host.preflight(turn, { ...authority, lease: { ...authority.lease, expiresAt: 0 } }))
    .toEqual({ status: 403, error: 'session_turn_authority_refused' });
  expect(configure).not.toHaveBeenCalled();
});
