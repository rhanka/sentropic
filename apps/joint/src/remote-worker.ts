import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parentPort, workerData } from 'node:worker_threads';
import type { FromThread, ThreadData, ToThread } from './protocol.ts';

interface RemoteRuntime {
  start(): Promise<{ readonly healthPort: number }>;
  stop(): Promise<void>;
}
interface RemoteModule {
  readMondayServerConfig(env: Record<string, string | undefined>): unknown;
  createMondayRemoteRuntime(config: unknown, deps: { useLiveAuth: true; onSuperseded: () => void }): RemoteRuntime;
}

const port = parentPort!;
const { root } = workerData as ThreadData;
const send = (message: FromThread) => { port.postMessage(message); };
let runtime: RemoteRuntime | undefined;
let stopping = false;

/** Remote's own clean stop: it alone writes the marker that avoids the lock at the next start. */
function stop() {
  if (stopping) return;
  stopping = true;
  void runtime?.stop().then(() => process.exit(0), () => process.exit(1));
}

port.on('message', (message: ToThread) => { if (message.type === 'stop') stop(); });

// Remote looks for its pages under the current directory, which belongs to the whole process.
process.env.REMOTE_UI_DIST_DIR ??= join(root, 'dist/ui');
const remote = await import(pathToFileURL(join(root, 'src/main.ts')).href) as RemoteModule;
if (stopping) process.exit(0);
try {
  runtime = remote.createMondayRemoteRuntime(remote.readMondayServerConfig(process.env), {
    useLiveAuth: true,
    onSuperseded: () => { send({ type: 'superseded' }); stop(); },
  });
} catch (error) {
  // Only a refused configuration is final. Anything else, such as a credential file missing
  // for a moment, ends the thread, and the supervisor starts it again.
  const message = error instanceof Error ? error.message : '';
  if (!/^Invalid Remote (?:Monday )?configuration: /u.test(message)) throw error;
  // These messages name the setting and the rule, never the value.
  send({ type: 'refused', reason: message.split('\n', 1)[0]! });
  process.exit(0);
}
const { healthPort } = await runtime.start();
send({ type: 'listening', target: { port: healthPort } });
