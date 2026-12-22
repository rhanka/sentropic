import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { FunctionStatus } from '../../src/protocol.ts';
import { freePort, until } from './host.ts';

/** The whole program in its own process, started with the documented command. */
export async function startProgram(t: TestContext, env: Record<string, string>, nodeOptions: readonly string[] = []) {
  const healthPort = await freePort();
  const main = fileURLToPath(new URL('../../src/main.ts', import.meta.url));
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', ...nodeOptions, main], {
    env: { HOME: '/tmp', JOINT_HEALTH_PORT: String(healthPort), ...env }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  const exited = once(child, 'exit') as Promise<[number | null, string | null]>;
  t.after(async () => { child.kill('SIGKILL'); await exited; });
  const health = (path: string) => fetch(`http://127.0.0.1:${healthPort}${path}`, { signal: AbortSignal.timeout(2_000) });
  const functions = async () => (await (await health('/functions')).json() as { functions: Record<string, FunctionStatus> }).functions;
  return {
    child, exited, health, functions, output: () => output,
    reach: (name: string, state: string) => until(`${name} ${state}`, async () => {
      assert.equal(child.exitCode, null, output);
      return (await functions().catch(() => undefined))?.[name]?.state === state;
    }, 20_000).catch((error: Error) => { throw new Error(`${error.message}\n${output}`); }),
    async stop() { child.kill('SIGTERM'); return (await exited)[0]; },
  };
}
