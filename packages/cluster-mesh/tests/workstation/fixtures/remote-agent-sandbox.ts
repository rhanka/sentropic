/**
 * A private remote-agent sandbox: its own root, keyring directory and runtime
 * directory under the package `tmp/`, never the operator's real ones.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateNodeKey } from '../../../src/workstation/local/h2a/runtime/remote-agent/node-key.js';

const packageTmp = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'tmp');

export const FAKE_ENROLMENT = {
  meshId: 'example-mesh',
  tenantId: 'example-tenant',
  endpoint: 'wss://remote.example.invalid/trunk',
  enrolmentRef: 'enr-example',
} as const;

export interface RemoteAgentSandbox {
  readonly base: string;
  readonly root: string;
  readonly configDir: string;
  readonly env: Record<string, string>;
  readonly nodeId: string;
  dispose(): void;
}

export function createRemoteAgentSandbox(): RemoteAgentSandbox {
  mkdirSync(packageTmp, { recursive: true });
  const base = mkdtempSync(join(packageTmp, 'ra-'));
  const root = join(base, 'root');
  const configDir = join(base, 'cfg');
  const home = join(base, 'home');
  const run = join(base, 'run');
  for (const dir of [root, configDir, home, run]) mkdirSync(dir, { mode: 0o700 });
  const env = {
    PATH: process.env['PATH'] ?? '/usr/bin:/bin',
    HOME: home,
    XDG_CONFIG_HOME: configDir,
    XDG_RUNTIME_DIR: run,
    H2A_REMOTE_CONTROL: '1',
    H2A_REMOTE_MESH_ID: FAKE_ENROLMENT.meshId,
    H2A_REMOTE_TENANT_ID: FAKE_ENROLMENT.tenantId,
    H2A_REMOTE_ENDPOINT: FAKE_ENROLMENT.endpoint,
    H2A_REMOTE_ENROLMENT_REF: FAKE_ENROLMENT.enrolmentRef,
  };
  const key = generateNodeKey({ configDir, env });
  if (key.state !== 'present') throw new Error(`fixture node key: ${key.state}`);
  return {
    base,
    root,
    configDir,
    env,
    nodeId: key.nodeId,
    dispose: () => rmSync(base, { recursive: true, force: true }),
  };
}
