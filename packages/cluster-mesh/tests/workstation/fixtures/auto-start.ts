import { join } from 'node:path';
import { onTestFinished, vi } from 'vitest';
import { saveEnrolmentRecord } from '../../../src/workstation/enrolment-client/enrolment-record.js';
import { localServicePaths } from '../../../src/workstation/local/paths.js';
import { readRemoteSetting } from '../../../src/workstation/local/remote-setting.js';
import { loadNodeKey } from '../../../src/workstation/local/h2a/runtime/remote-agent/node-key.js';
import { enableRemoteAutoStart, prepareAutomaticStart } from '../../../src/workstation/local/h2a/runtime/remote-agent/auto-start.js';
import * as service from '../../../src/workstation/local/h2a/runtime/remote-agent/service.js';
import { createRemoteAgentSandbox, FAKE_ENROLMENT } from './remote-agent-sandbox.js';

export const epoch = 1_800_000_000_000;
export const day = 86_400_000;
/** A site of the fixed list. `fetch` is closed below, so no test can reach it. */
export const SITE = { meshId: 'remote-preprod', origin: 'https://preprod.remote.sent-tech.ca',
  endpoint: 'wss://preprod.remote.sent-tech.ca/trunk/v1' } as const;
export const sample = (utcMs = epoch) => ({
  sample: vi.fn(async () => ({ ok: true as const, sample: { bootTimeMs: 20_000, utcMs, utcErrorBoundMs: 10 } })),
});

export function pairedBox() {
  const box = createRemoteAgentSandbox();
  const { root, env, configDir } = box;
  vi.stubEnv('XDG_RUNTIME_DIR', env.XDG_RUNTIME_DIR);
  vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('no network'); }));
  onTestFinished(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); box.dispose(); });
  const key = loadNodeKey(box);
  if (key.state !== 'present') throw new Error('missing fixture key');
  const clusterId = 'chosen';
  const record = {
    version: 1 as const, clusterId, nodeId: key.nodeId, fingerprint: key.fingerprint, clientVersion: '0.98.12',
    meshId: SITE.meshId, tenantId: FAKE_ENROLMENT.tenantId, enrolmentRef: FAKE_ENROLMENT.enrolmentRef,
    publicOrigin: SITE.origin, enrolledAt: new Date(epoch).toISOString(),
    hardExpiresAt: new Date(epoch + 90 * day).toISOString(), refreshExpiresAt: new Date(epoch + 14 * day).toISOString(),
  };
  const path = saveEnrolmentRecord(configDir, record);
  const choice = { root, env, configDir, clusterId, confirm: 'autostart' };
  const tty = vi.spyOn(service, 'defaultIsInteractive').mockReturnValue(true);
  const setting = join(localServicePaths(env, process.getuid!(), 'remote').stateDir, 'remote.json');
  async function enable() {
    const message = await enableRemoteAutoStart(choice);
    env.SENTROPIC_REMOTE_START = readRemoteSetting(env)!.id;
    return message;
  }
  async function prepare() {
    const result = await prepareAutomaticStart(env, sample());
    if ('exit' in result) throw new Error(result.reason);
    return result;
  }
  return { ...box, path, record, setting, choice, tty, enable, prepare };
}
