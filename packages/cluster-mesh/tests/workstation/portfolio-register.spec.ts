import { afterEach, expect, it, vi } from 'vitest';
import * as ports from '../../src/workstation/local/h2a/inject-ports.js';
import { readRegister } from '../../src/workstation/portfolio/register.js';

afterEach(() => { vi.restoreAllMocks(); });
const early = '2026-01-01T00:00:00Z';
const late = '2026-01-02T00:00:00Z';

function register(state: string, entries: unknown[]) {
  vi.spyOn(ports, 'loadH2aRuntime').mockResolvedValue({ resolveRegistryPath: () => '/registry',
    readTempAuditRegistryAsync: async () => ({ state, entries }) });
  vi.spyOn(ports, 'readMcpDelegationAttestations').mockReturnValue({ known: true, values: [{ version: 1, origin: 'mcp:h2a_run',
    workerTmuxSession: 'worker', workerPid: 9, delegatorInstance: 'claude:Demo', delegatorTmuxSession: 'main', recordedAt: late }] });
  return readRegister('/root', {});
}

it('takes the latest entry of each terminal, and the two proofs of a parent', async () => {
  const { conversations, parents } = await register('ok', [null, { convId: 'no terminal' },
    { tmuxSession: 'tool', convId: 'new', lastSeenAt: late }, { tmuxSession: 'tool', convId: 'old', lastSeenAt: early },
    { tmuxSession: 'reused', convId: 'old', lastSeenAt: early }, { tmuxSession: 'reused', lastSeenAt: late },
    { tmuxSession: 'job', delegationOrigin: 'cli:h2a-delegate', delegatorTmuxSession: 'tool', lastSeenAt: late },
    { tmuxSession: 'claimed', delegatorTmuxSession: 'tool', lastSeenAt: late }]);
  expect([...conversations]).toEqual([['tool', 'new']]);
  expect([...parents]).toEqual([['job', 'tool'], ['worker', 'main']]);
});

it('refuses an unreadable register', async () => {
  await expect(register('corrupt', [])).rejects.toThrow('Unreadable register');
});
