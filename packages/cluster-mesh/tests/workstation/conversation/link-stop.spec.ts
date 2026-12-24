import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createCatalogueProjector } from '../../../src/workstation/local/h2a/runtime/remote-agent/catalogue-watch.js';
import { sendRemoteRunnerControl } from '../../../src/workstation/local/h2a/runtime/remote-agent/runner-control.js';
import { startRemoteRunnerWorker } from '../../../src/workstation/local/h2a/runtime/remote-agent/runner-worker.js';
import { disableRemoteControlServing } from '../../../src/workstation/local/h2a/runtime/remote-agent/serving-state.js';
import { clearShareOptIn } from '../../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { revokeSessionShare } from '../../../src/workstation/local/h2a/runtime/remote-agent/share-revocation.js';
import { createStaticTrunkContractProvider } from '../../../src/workstation/local/h2a/runtime/remote-agent/trunk-contract.js';
import { createRemoteAgentSandbox } from '../fixtures/remote-agent-sandbox.js';
import { shared, until } from './broker.js';
import { fakeClaude, SESSION, user } from './fixtures.js';
import { idle, Reader, start } from './reader.js';

function privateFiles(home: string) {
  const folder = join(home, '.config', 'sentropic', 'live-text');
  const base = join(folder, SESSION);
  expect(existsSync(base + '.want')).toBe(true);
  for (const suffix of ['.part', '.live', '.ask']) writeFileSync(base + suffix, 'synthetic', { mode: 0o600 });
  return folder;
}

it('checks expiry again after encoding and keeps the scan open for a kill', async () => {
  let boot = 100_000;
  const { broker, watch, claude, catalogue, client } = await shared(true, 'demo', () => boot);
  const folder = join(claude.env.HOME, '.config', 'sentropic', 'live-text');
  let crossed = false;
  broker.beforeSend = record => {
    if (record.t !== 'sx.event' || record.cliSeq !== 2) return;
    boot += 6_000;
    crossed = true;
    queueMicrotask(() => broker.say({ t: 'kill', ch: 0, killId: 'queued' }));
  };
  watch();
  await until(() => crossed && client.getState() === 'killed');
  expect(broker.of('sx.event').map(r => r.cliSeq)).toEqual([1]);
  expect(broker.of('bye')).toMatchObject([{ reason: 'killed', killId: 'queued' }]);
  expect(broker.heard.map(({ record }) => record.s)).toEqual(broker.heard.map((_, i) => i + 1));
  expect(catalogue.getProjection()).toBeNull();
  await until(() => readdirSync(folder).length === 0);
});

it('finishes private file removal even when the socket detached before shutdown', async () => {
  const claude = fakeClaude(idle);
  const module = start(claude);
  const reader = new Reader(module, claude);
  reader.grant();
  await until(() => reader.events.length > 0);
  const folder = privateFiles(claude.env.HOME);
  reader.open = false;
  module.detach(reader.ch);
  await module.dispose();
  expect(readdirSync(folder)).toEqual([]);
});

