import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { createRemoteAgentSandbox, FAKE_ENROLMENT } from '../fixtures/remote-agent-sandbox.js';
import { handleRemoteKillAsync, handleRemoteOffAsync } from '../../../src/workstation/local/h2a/runtime/mcp/handlers.js';
import { nativeCatalogueSid } from '../../../src/workstation/local/h2a/runtime/remote-agent/catalogue.js';
import { resolveNodeKeyDir } from '../../../src/workstation/local/h2a/runtime/remote-agent/keyring.js';
import {
  remoteRunnerSocketPath, startRemoteRunnerControlServer, writeRemoteRunnerRecord,
} from '../../../src/workstation/local/h2a/runtime/remote-agent/runner-control.js';
import { resolveQualifiedClockPath } from '../../../src/workstation/local/h2a/runtime/remote-agent/qualified-clock-anchor.js';
import { resolveRunnerAuthorityPath } from '../../../src/workstation/local/h2a/runtime/remote-agent/runner-authority-store.js';
import { readRemoteControlKillFlag, remoteControlDurableKill, runRemoteControlVerb, runRemoteControlVerbAsync } from '../../../src/workstation/local/h2a/runtime/remote-agent/service.js';
import { readRemoteControlServingState } from '../../../src/workstation/local/h2a/runtime/remote-agent/serving-state.js';
import { readShareAllowlist, setShareOptIn } from '../../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { resolveShareRevocationSignalPath } from '../../../src/workstation/local/h2a/runtime/remote-agent/share-revocation.js';
import { readLinkStatusFile, TrunkClient } from '../../../src/workstation/local/h2a/runtime/remote-agent/trunk-client.js';
import { createStaticTrunkContractProvider } from '../../../src/workstation/local/h2a/runtime/remote-agent/trunk-contract.js';
import { createEmptyCatalogueSource, createRemoteUpRunner } from '../../../src/workstation/local/h2a/runtime/remote-agent/up-runner.js';
import { Broker, until } from './broker.js';
import { stalled } from './stalled.js';

const cleanups: (() => void)[] = [];
afterEach(() => { for (const dispose of cleanups.splice(0).reverse()) dispose(); });

function setup(fromEnvironment = false) {
  const sandbox = createRemoteAgentSandbox();
  cleanups.push(() => sandbox.dispose());
  const { root, configDir, env, nodeId } = sandbox;
  const where = { root, configDir: fromEnvironment ? resolveNodeKeyDir({ env }) : configDir, env };
  const share = () => {
    expect(setShareOptIn({ ...where, sid: nativeCatalogueSid('demo'), hostGeneration: 'g', incarnation: 'i',
      liveChat: true, historyConsent: 'unmasked-history-v1' }).ok).toBe(true);
    mkdirSync(root + '/remote-control', { recursive: true });
    writeFileSync(resolveRunnerAuthorityPath(where), 'synthetic authority');
    writeFileSync(resolveQualifiedClockPath(root), 'synthetic clock');
  };
  const checkFence = () => {
    expect(readShareAllowlist(where)).toMatchObject({ ok: true, file: { entries: [] } });
    expect(existsSync(resolveRunnerAuthorityPath(where))).toBe(false);
    expect(existsSync(resolveQualifiedClockPath(root))).toBe(false);
  };
  return { where, root, nodeId, share, checkFence };
}

it.each(['off', 'down', 'revoke'])('reports a committed %s awaiting confirmation and accepts a retry', async verb => {
  const { where, root, share, checkFence } = setup();
  share();
  const run = () => runRemoteControlVerbAsync(verb, { ...where, session: nativeCatalogueSid('demo'),
    isInteractive: true, confirm: verb, ackTimeoutMs: 0 });
  await stalled(where, async () => {
    expect(await run()).toMatchObject({ ok: false, message: expect.stringMatching(/withdrawal is in force.*retry.*confirm/i) });
    expect(readShareAllowlist(where)).toMatchObject({ ok: true, file: { entries: [] } });
    if (verb === 'down') {
      expect(readLinkStatusFile(root)?.state).toBe('stopped');
      checkFence();
    }
    if (verb === 'off') expect(existsSync(resolveShareRevocationSignalPath(where))).toBe(true);
  });
  expect((await run()).ok).toBe(true);
});

it.each(['kill', 'off'])('delivers %s over the control socket even when a sender has stalled', async verb => {
  const { where, root, share } = setup(true);
  share();
  const socketPath = remoteRunnerSocketPath(where);
  const requests: unknown[] = [];
  const runnerId = 'synthetic-runner';
  const control = await startRemoteRunnerControlServer({ ...where, runnerId, socketPath, handle(request) {
    requests.push(request);
    return { ok: true, op: request.op, running: false, ack: true };
  } });
  if (!control.ok) throw new Error(control.reason);
  cleanups.push(() => control.server.close());
  expect(writeRemoteRunnerRecord(where, { pid: process.pid, runnerId, socketPath })).toBe(true);
  const sid = nativeCatalogueSid('demo');
  await stalled(where, async () => {
    for (const key of ['XDG_CONFIG_HOME', 'XDG_RUNTIME_DIR', 'HOME', 'H2A_REMOTE_CONTROL']) vi.stubEnv(key, where.env[key]);
    vi.stubEnv('H2A_REMOTE_OFF', undefined);
    try {
      const result = verb === 'kill' ? await handleRemoteKillAsync(root) : await handleRemoteOffAsync(root, { session: sid });
      expect(requests).toEqual([verb === 'kill' ? { op: 'stop', reason: 'kill' } : { op: 'revoke-session', sid }]);
      expect(result).toMatchObject({ error: expect.stringMatching(/in force.*retry/i) });
    } finally { vi.unstubAllEnvs(); }
  });
});

it('reads the kill back and reports only the missing confirmation, without a bye', async () => {
  const { where, root, share, checkFence } = setup();
  share();
  await stalled(where, () => {
    const result = remoteControlDurableKill(root, where);
    expect(result).toMatchObject({ ok: false, flagWritten: true, denyConfirmed: false, reason: 'deny-unconfirmed',
      message: expect.stringMatching(/withdrawal is in force.*retry.*confirm/i) });
    expect(result).not.toHaveProperty('bye');
    expect(readRemoteControlKillFlag(root).kill).toBe(true);
    checkFence();
  });
  expect(remoteControlDurableKill(root, where)).toMatchObject({ ok: true, revoked: 0 });
});

it('explains how to confirm a local kill and cannot resurrect the prior share', async () => {
  const { where, share, checkFence } = setup();
  share();
  await stalled(where, () => {
    expect(runRemoteControlVerb('kill', where)).toMatchObject({ ok: false,
      message: expect.stringMatching(/withdrawal is in force.*retry.*confirm/i) });
  });
  expect(runRemoteControlVerb('reactivate', { ...where, isInteractive: true, confirm: 'reactivate' }).ok).toBe(true);
  checkFence();
});
