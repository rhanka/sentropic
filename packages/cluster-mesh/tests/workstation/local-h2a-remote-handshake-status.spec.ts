/**
 * A handshake the broker refuses must leave a trace: `link-status.json` names
 * the state and the `err` code after every failed attempt, and `status` tells
 * the owner what to do when the refusal waits for them. The broker is a fake
 * in-memory peer; nothing here opens a socket.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { runRemoteControlVerb } from '../../src/workstation/local/h2a/runtime/remote-agent/service.js';
import {
  readLinkStatusFile,
  TrunkClient,
  writeLinkStatusFile,
  type TrunkConnectionHandlers,
} from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-client.js';
import { createStaticTrunkContractProvider } from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-contract.js';
import { createEmptyCatalogueSource } from '../../src/workstation/local/h2a/runtime/remote-agent/up-runner.js';
import { createRemoteAgentSandbox, FAKE_ENROLMENT, type RemoteAgentSandbox } from './fixtures/remote-agent-sandbox.js';

const sandboxes: RemoteAgentSandbox[] = [];
afterEach(() => {
  for (const sandbox of sandboxes.splice(0)) sandbox.dispose();
});

function frame(record: Record<string, unknown>): Uint8Array {
  const body = Buffer.from(JSON.stringify(record));
  const head = Buffer.alloc(4);
  head.writeUInt32BE(body.length);
  return Buffer.concat([head, body]);
}

/** One client against a peer that answers every `auth` with the next refusal. */
function refusedLink(refusals: readonly { code: string; retryable: boolean }[], afterHello = true) {
  const sandbox = createRemoteAgentSandbox();
  sandboxes.push(sandbox);
  let now = 1_700_000_000_000;
  const timers: { at: number; fn: () => void }[] = [];
  let attempts = 0;
  const client = new TrunkClient({
    root: sandbox.root,
    env: sandbox.env,
    enrolment: { ...FAKE_ENROLMENT, nodeId: sandbox.nodeId },
    nodeKeyOptions: { configDir: sandbox.configDir, env: sandbox.env },
    authorityStore: { configDir: sandbox.configDir, env: sandbox.env },
    connector: {
      open(_endpoint, handlers: TrunkConnectionHandlers) {
        const refusal = refusals[Math.min(attempts, refusals.length - 1)]!;
        attempts += 1;
        const err = (s: number) => frame({ v: 1, t: 'err', ch: 0, s, ...refusal });
        if (!afterHello) handlers.onMessage(err(1));
        else {
          handlers.onMessage(
            frame({
              v: 1, t: 'hello', ch: 0, s: 1, nonce: 'n'.repeat(43),
              meshId: FAKE_ENROLMENT.meshId, endpoint: FAKE_ENROLMENT.endpoint, tenantId: FAKE_ENROLMENT.tenantId,
              serverTime: now, protocolVersions: [1, 2],
            }),
          );
          handlers.onMessage(err(2));
        }
        return { send: () => undefined, close: () => undefined };
      },
    },
    contract: createStaticTrunkContractProvider(),
    clock: {
      now: () => now,
      setTimeout: (fn, ms) => {
        const timer = { at: now + ms, fn };
        timers.push(timer);
        return timer;
      },
      clearTimeout: (handle) => {
        const index = timers.indexOf(handle as (typeof timers)[number]);
        if (index >= 0) timers.splice(index, 1);
      },
    },
    catalogue: createEmptyCatalogueSource(),
    random: () => 0.5,
  });
  // What `up` leaves behind before the worker dials.
  writeLinkStatusFile(sandbox.root, { state: 'stopped', reason: 'up', updatedAt: now });
  client.start();
  return {
    sandbox,
    client,
    attempts: () => attempts,
    advance(ms: number) {
      now += ms;
      for (const timer of timers.splice(0).sort((a, b) => a.at - b.at)) {
        if (timer.at <= now) timer.fn();
        else timers.push(timer);
      }
    },
  };
}

const statusOf = (sandbox: RemoteAgentSandbox) => {
  const result = runRemoteControlVerb('status', { root: sandbox.root, configDir: sandbox.configDir, env: sandbox.env });
  if (!result.ok) throw new Error(result.message);
  return result;
};

describe('remote handshake refusals are written to the link status', () => {
  it.each(['recovery-required', 'broker-fence-pending', 'broker-generation-unconfirmed'])(
    'a retryable %s is recorded, and the client keeps retrying',
    (code) => {
      const link = refusedLink([{ code, retryable: true }]);
      expect(readLinkStatusFile(link.sandbox.root)).toMatchObject({ state: 'disconnected', reason: code });
      expect(link.client.getState()).toBe('disconnected');
      link.advance(2_000);
      expect(link.attempts()).toBe(2);
      link.client.stop('test');
    },
  );

  it('every attempt writes its own code and its own time', () => {
    const link = refusedLink([
      { code: 'broker-fence-pending', retryable: true },
      { code: 'recovery-required', retryable: true },
    ]);
    const first = readLinkStatusFile(link.sandbox.root)!;
    link.advance(2_000);
    const second = readLinkStatusFile(link.sandbox.root)!;
    expect([first.reason, second.reason]).toEqual(['broker-fence-pending', 'recovery-required']);
    expect(second.updatedAt).toBe(first.updatedAt + 2_000);
    link.client.stop('test');
  });

  it('a refusal sent instead of `hello` is recorded too', () => {
    const link = refusedLink([{ code: 'recovery-required', retryable: true }], false);
    expect(readLinkStatusFile(link.sandbox.root)).toMatchObject({ state: 'disconnected', reason: 'recovery-required' });
    link.client.stop('test');
  });
});

describe('`status` says what the owner must do', () => {
  it.each(['hard-expired', 'revoked', 'killed', 'down', 'unsafe reason'])(
    'shows a safe stop reason except for ordinary down (%s)', reason => {
      const sandbox = createRemoteAgentSandbox();
      sandboxes.push(sandbox);
      writeLinkStatusFile(sandbox.root, { state: 'stopped', reason, updatedAt: Date.now() });
      const result = statusOf(sandbox);
      expect(result.status?.link?.reason).toBe(reason);
      const suffix = reason === 'down' || reason === 'unsafe reason' ? '' : ':' + reason;
      expect(result.line).toContain(' link=stopped' + suffix + ' ');
    });

  it('recovery-required: the owner must confirm on the site page', () => {
    const link = refusedLink([{ code: 'recovery-required', retryable: true }]);
    const result = statusOf(link.sandbox);
    expect(result.status?.linkAdvice).toMatch(/owner must confirm the recovery on the remote-control site page/);
    expect(result.line).toContain('link=disconnected:recovery-required');
    expect(result.line).toContain(result.status!.linkAdvice!);
    link.client.stop('test');
    expect(statusOf(link.sandbox).status?.linkAdvice).toBeNull();
  });

  it('another refusal names its code and asks nothing of the owner', () => {
    const link = refusedLink([{ code: 'broker-fence-pending', retryable: true }]);
    const result = statusOf(link.sandbox);
    expect(result.status?.linkAdvice).toBeNull();
    expect(result.line).toContain('link=disconnected:broker-fence-pending');
    link.client.stop('test');
  });
});
