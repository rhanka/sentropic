import assert from 'node:assert/strict';
import { test } from 'node:test';
import { activationCooldown, bridgeNonceTimeout, controlReaderBridge } from '../shell/svelte/src/reader-bridge.ts';

const scope = { artifactId: 'artifact', releaseId: 'release', targetOrigin: 'https://content.example.test', channel: 'stable' as const };
// setImmediate is not mocked: it lets the activation's promise chain finish.
const settle = () => new Promise((resolve) => setImmediate(resolve));
const nonceOf = (letter: string) => ({ type: 'reader-nonce', nonce: letter.repeat(43) });

function harness() {
  const sent: unknown[][] = [];
  const windowOf = (name: string) => ({ name, postMessage: (...args: unknown[]) => sent.push([name, ...args]) });
  let frame: HTMLIFrameElement | undefined;
  const activations: string[] = [];
  let ready = 0;
  const bridge = controlReaderBridge(() => frame, scope, {
    activateReader: async (input) => {
      activations.push(input.nonce);
      return { flowId: input.nonce, ticketId: 'ticket', targetOrigin: scope.targetOrigin };
    },
  }, () => { ready += 1; }, () => assert.fail('unexpected reader failure'));
  const mount = (name: string) => {
    const source = windowOf(name);
    frame = { contentWindow: source } as unknown as HTMLIFrameElement;
    return (data: unknown) => bridge({ data, source, origin: scope.targetOrigin } as unknown as MessageEvent);
  };
  return { bridge, mount, sent, activations, ready: () => ready };
}

test('a fresh bridge inside the activation cooldown is activated when it ends, not dropped', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const { mount, sent, activations, ready } = harness();
  const first = mount('first');
  await first(nonceOf('a'));
  await first({ type: 'reader-active' });
  assert.deepEqual(activations, ['a'.repeat(43)]);
  assert.equal(ready(), 1);

  // The shell mounts a new bridge 10 s later (a retry after a failed renewal).
  t.mock.timers.tick(10_000);
  const second = mount('second');
  await second(nonceOf('b'));
  // The same frame repeating its nonce never adds an activation.
  await second(nonceOf('c'));
  assert.equal(activations.length, 1);
  t.mock.timers.tick(activationCooldown - 10_000 - 1);
  assert.equal(activations.length, 1);
  t.mock.timers.tick(1);
  await settle();
  assert.deepEqual(activations, ['a'.repeat(43), 'b'.repeat(43)]);
  assert.deepEqual(sent.at(-1), ['second', { type: 'reader-ticket', flowId: 'b'.repeat(43), ticketId: 'ticket' }, scope.targetOrigin]);
  await second({ type: 'reader-active' });
  assert.equal(ready(), 2);
});

test('a bridge that reloads itself inside the cooldown stays ignored', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const { mount, activations } = harness();
  const frame = mount('frame');
  await frame(nonceOf('a'));
  await frame({ type: 'reader-active' });
  // A navigation inside the same frame element keeps its WindowProxy: not a fresh bridge.
  await frame(nonceOf('b'));
  t.mock.timers.tick(activationCooldown * 2);
  await settle();
  assert.deepEqual(activations, ['a'.repeat(43)]);
});

test('a wall clock past the cooldown activates at once, and stop cancels a deferred activation', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const { bridge, mount, activations } = harness();
  await mount('first')(nonceOf('a'));
  // A sleeping phone: the timer clock stood still, the wall clock moved on.
  t.mock.timers.setTime(1_000_000 + activationCooldown);
  await mount('second')(nonceOf('b'));
  assert.equal(activations.length, 2);
  // Within the cooldown again, a fresh bridge is deferred; stop() cancels it.
  await mount('third')(nonceOf('c'));
  bridge.stop();
  t.mock.timers.tick(activationCooldown);
  await settle();
  assert.equal(activations.length, 2);
});

test('a failed activation does not trigger the cooldown for the next fresh bridge', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const sent: unknown[][] = [];
  const windowOf = (name: string) => ({ name, postMessage: (...args: unknown[]) => sent.push([name, ...args]) });
  let frame: HTMLIFrameElement | undefined;
  let shouldFail = true;
  const activations: string[] = [];
  let ready = 0;
  let failures = 0;
  const bridge = controlReaderBridge(() => frame, scope, {
    activateReader: async (input) => {
      activations.push(input.nonce);
      if (shouldFail) throw new Error('network flap');
      return { flowId: input.nonce, ticketId: 'ticket', targetOrigin: scope.targetOrigin };
    },
  }, () => { ready += 1; }, () => { failures += 1; });
  const mount = (name: string) => {
    const source = windowOf(name);
    frame = { contentWindow: source } as unknown as HTMLIFrameElement;
    return (data: unknown) => bridge({ data, source, origin: scope.targetOrigin } as unknown as MessageEvent);
  };

  const first = mount('first');
  await first(nonceOf('a'));
  assert.deepEqual(activations, ['a'.repeat(43)]);
  assert.equal(failures, 1);
  assert.equal(ready, 0);

  // Two seconds later (well inside the 30 s cooldown), a fresh bridge recovers immediately.
  shouldFail = false;
  t.mock.timers.tick(2_000);
  const second = mount('second');
  await second(nonceOf('b'));
  assert.deepEqual(activations, ['a'.repeat(43), 'b'.repeat(43)]);
  assert.deepEqual(sent.at(-1), ['second', { type: 'reader-ticket', flowId: 'b'.repeat(43), ticketId: 'ticket' }, scope.targetOrigin]);
  await second({ type: 'reader-active' });
  assert.equal(ready, 1);

  // Now that an activation succeeded, the cooldown applies again.
  t.mock.timers.tick(2_000);
  await mount('third')(nonceOf('c'));
  assert.equal(activations.length, 2);
});

test('expectNonce times out once after bridgeNonceTimeout and is cleared by a valid nonce or stop', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  let frame: HTMLIFrameElement | undefined;
  let ready = 0;
  let failures = 0;
  const activations: string[] = [];
  const bridge = controlReaderBridge(() => frame, scope, {
    activateReader: async (input) => {
      activations.push(input.nonce);
      return { flowId: input.nonce, ticketId: 'ticket', targetOrigin: scope.targetOrigin };
    },
  }, () => { ready += 1; }, () => { failures += 1; });
  const mount = (name: string) => {
    const source = { name, postMessage: () => {} };
    frame = { contentWindow: source } as unknown as HTMLIFrameElement;
    return (data: unknown) => bridge({ data, source, origin: scope.targetOrigin } as unknown as MessageEvent);
  };

  // A silent bridge fails exactly at bridgeNonceTimeout.
  const first = mount('first');
  bridge.expectNonce();
  assert.equal(bridge.waitingForNonce(), true);
  t.mock.timers.tick(bridgeNonceTimeout - 1);
  assert.equal(failures, 0);
  assert.equal(bridge.waitingForNonce(), true);
  t.mock.timers.tick(1);
  assert.equal(failures, 1);
  assert.equal(bridge.waitingForNonce(), false);

  // A valid nonce before the timeout cancels it (and activates immediately).
  bridge.expectNonce();
  t.mock.timers.tick(1_000);
  await first(nonceOf('a'));
  assert.equal(bridge.waitingForNonce(), false);
  await first({ type: 'reader-active' });
  assert.equal(ready, 1);
  t.mock.timers.tick(bridgeNonceTimeout);
  assert.equal(failures, 1);

  // An ignored same-frame nonce inside the cooldown does not clear a pending wait.
  bridge.expectNonce();
  await first(nonceOf('b'));
  assert.equal(bridge.waitingForNonce(), true);
  assert.equal(activations.length, 1);

  // A fresh bridge nonce accepted into the cooldown wait clears the nonce timeout.
  const second = mount('second');
  await second(nonceOf('c'));
  assert.equal(bridge.waitingForNonce(), false);
  t.mock.timers.tick(bridgeNonceTimeout);
  assert.equal(failures, 1);

  // cancelNonce and stop both clear a pending wait without firing a failure.
  bridge.expectNonce();
  assert.equal(bridge.waitingForNonce(), true);
  bridge.cancelNonce();
  assert.equal(bridge.waitingForNonce(), false);
  t.mock.timers.tick(bridgeNonceTimeout);
  assert.equal(failures, 1);

  bridge.expectNonce();
  bridge.stop();
  assert.equal(bridge.waitingForNonce(), false);
  t.mock.timers.tick(bridgeNonceTimeout);
  assert.equal(failures, 1);
});

test('failLoad reports one failure while awaiting a nonce and cancels the timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  let frame: HTMLIFrameElement | undefined;
  let failures = 0;
  const bridge = controlReaderBridge(() => frame, scope, {
    activateReader: async (input) => ({ flowId: input.nonce, ticketId: 'ticket', targetOrigin: scope.targetOrigin }),
  }, () => {}, () => { failures += 1; });
  const source = { postMessage: () => {} };
  frame = { contentWindow: source } as unknown as HTMLIFrameElement;

  bridge.expectNonce();
  bridge.failLoad();
  bridge.failLoad();
  assert.equal(failures, 1);
  assert.equal(bridge.waitingForNonce(), false);
  t.mock.timers.tick(bridgeNonceTimeout);
  assert.equal(failures, 1);

  // Once a nonce arrived, failLoad is ignored.
  bridge.expectNonce();
  await bridge({ data: nonceOf('a'), source, origin: scope.targetOrigin } as unknown as MessageEvent);
  bridge.failLoad();
  assert.equal(failures, 1);
});
