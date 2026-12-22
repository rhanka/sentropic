// A Remote product with the two functions the thread entry calls, and one setting to choose what happens.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

type Settings = Readonly<Record<string, string | undefined>>;

export function readMondayServerConfig(env: Settings): Settings {
  if (env.REMOTE_CASE === 'expired') {
    throw new Error('Invalid Remote Monday configuration: REMOTE_V1_EXPIRES_AT must be within the mandatory 14-day timebox');
  }
  if (env.REMOTE_CASE === 'opaque') throw new Error(`cannot open ${env.REMOTE_SECRET}`);
  if (env.REMOTE_CREDENTIAL_FILE) readFileSync(env.REMOTE_CREDENTIAL_FILE);
  return env;
}

export function createMondayRemoteRuntime(config: Settings, deps: { useLiveAuth: boolean; onSuperseded: () => void }) {
  const say = (word: string) => { process.stderr.write(`remote fixture: ${word}\n`); };
  const latches = config.REMOTE_CASE === 'locked' ? ['recovery_required'] : [];
  const server = createServer((req, res) => {
    if (req.url === '/case/superseded') deps.onSuperseded();
    if (req.url === '/case/throw') setImmediate(() => { throw new Error(`leak ${config.REMOTE_SECRET}`); });
    res.end(JSON.stringify({ pg: true, audit: true, brokerGeneration: '1', latches }));
  });
  return {
    async start() {
      say(`ui ${config.REMOTE_UI_DIST_DIR} live ${deps.useLiveAuth}`);
      await new Promise<void>((resolve) => { server.listen(Number(config.REMOTE_HEALTH_PORT), '127.0.0.1', resolve); });
      return { publicPort: 0, healthPort: (server.address() as AddressInfo).port };
    },
    async stop() {
      if (config.REMOTE_CASE === 'stuck') await new Promise(() => undefined);
      server.close();
      server.closeAllConnections();
      say('clean stop');
    },
  };
}
