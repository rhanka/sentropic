// The supervisor with one function that fills its memory in one go, and one that does nothing.
import { checkPages } from '../../src/health.ts';
import type { FunctionSpec } from '../../src/protocol.ts';
import { createSupervisor } from '../../src/supervisor.ts';

const spec = (name: string, env: Record<string, string>): FunctionSpec => ({
  name, env, memoryMb: 448, memoryCutMb: 384, stopGraceMs: 1_000, data: { root: '/unused' },
  entry: new URL('./stand-in.ts', import.meta.url), check: checkPages,
});
createSupervisor([spec('pages', { STAND_IN_START: 'fill-at-once' }), spec('remote', {})]).start();
