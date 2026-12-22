// Start command: node --disable-warning=ExperimentalWarning /srv/joint/src/main.ts
import { once } from 'node:events';
import { type FunctionConfig, type JointConfig, takeJointConfig } from './config.ts';
import { checkPages, checkRemote, createHealthServer } from './health.ts';
import type { FunctionSpec } from './protocol.ts';
import { createSupervisor, describeError } from './supervisor.ts';

/** Shorter than the 30 s the pod is given to stop. */
const hardStopMs = 25_000;
const log = (message: string) => { process.stderr.write(message + '\n'); };

function specOf({ name, root, port, env, memoryMb, memoryCutMb }: FunctionConfig): FunctionSpec {
  // Neither entry is loaded here: each one runs only in its own thread, when it is enabled.
  const own = name === 'pages'
    ? { entry: new URL('./pages-worker.ts', import.meta.url), check: checkPages, stopGraceMs: 10_000 }
    : { entry: new URL('./remote-worker.ts', import.meta.url), check: checkRemote, stopGraceMs: 15_000 };
  return { name, env, memoryMb, memoryCutMb, data: { root, ...(port ? { port } : {}) }, ...own };
}

async function run({ functions, healthPort, unknown }: JointConfig) {
  if (unknown.length) log(`joint: settings not given to any function: ${unknown.join(', ')}`);
  const supervisor = createSupervisor(functions.map(specOf), { log });
  const health = createHealthServer(supervisor);
  health.listen(healthPort, '0.0.0.0');
  await once(health, 'listening');
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    setTimeout(() => { process.exit(1); }, hardStopMs).unref();
    void supervisor.stop().then((clean) => { process.exit(clean ? 0 : 1); });
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  supervisor.start();
}

let config: JointConfig;
try {
  config = takeJointConfig(process.env);
} catch (error) {
  // These messages name the setting and the rule, never the value.
  log(error instanceof Error ? error.message : 'Invalid joint configuration');
  process.exit(1);
}
run(config).catch((error: unknown) => {
  log(`joint: could not start: ${describeError(error)}`);
  process.exit(1);
});
