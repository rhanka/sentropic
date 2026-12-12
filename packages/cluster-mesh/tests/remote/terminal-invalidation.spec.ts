// RM-C rebuild Lot C — permanent invalidation of retained terminal handles
// (DESIGN-state-model.md §4.1, I1, I3, I13; SPEC_EVOL_REMOTE_FASTLANE.md
// §7.1, §7.2, §7.5). A binding belongs to exactly one hop generation: once
// the link terminates or installs a replacement generation, every retained
// handle of that table is a refusal for good — never a renewable credential.
import { describe, expect, it } from 'vitest';
import { type TrunkLinkOwner, type TrunkLinkRole } from '../../src/trunk/link.js';
import { createTrunkTestLink } from './link-testkit.js';
import { activateTrunkApp, activateTrunkLink, TRUNK_TEST_ATTACHMENT } from './link-testkit.js';

const ATTACHMENT = TRUNK_TEST_ATTACHMENT;

const openLink = (
  role: TrunkLinkRole,
  nodes: readonly string[] = ['node-1', 'node-2'],
): TrunkLinkOwner => {
  const link = createTrunkTestLink({ attachment: ATTACHMENT, authorizedNodes: [...nodes], role });
  if (role === 'node') activateTrunkLink(link);
  else activateTrunkApp(link);
  return link;
};

const openedPayload = {
  generation: 4,
  incarnation: 7,
  status: 'open',
  latestSeq: 12,
  gap: false,
  modePrefix: '',
  controllerEpoch: 0,
  holderKind: 'none' as const,
  size: { cols: 80, rows: 24 },
};

describe('RM-C terminal invalidation on termination (I3, I13)', () => {
  it('refuses app resume and re-open after termination without allocating or emitting', () => {
    const link = openLink('app');
    const cap = link.issueCapability({ purpose: 'terminal', direction: 'app-to-node' });
    const binding = link.bindTerminal(cap, { attachment: ATTACHMENT, sid: 's-1', nodeId: 'node-1' });
    if (!binding.ok) throw new Error(`expected a binding: ${binding.code}`);
    link.terminate('terminal-protocol', { lifecycleToken: link.lifecycleToken() });
    const before = link.snapshot();
    const recovery = { mode: 'observe' as const, afterSeq: 7, receivedSegBytes: 0, cols: 80, rows: 24 };

    expect(link.reopenTerminal(cap, binding.handle, recovery)).toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(link.translateResume(cap, {
      ...recovery, sid: 's-2', nodeId: 'node-1', ch: 3, generation: 1, incarnation: 1,
      epoch: null, lastAckedInSeq: 0,
    })).toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(link.binding(3)).toBeNull();
    expect(binding.handle.channel()).toBeNull();
    expect(link.snapshot()).toEqual(before);
  });

  it('closes every lookup, allocation, confirmation and resume of the terminated table', () => {
    const link = openLink('node');
    const bound = link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: ATTACHMENT, sid: 's-1', nodeId: 'node-1' });
    if (!bound.ok) throw new Error(`expected a binding: ${bound.code}`);
    const toApp = link.issueCapability({ purpose: 'terminal', direction: 'node-to-app' });
    if (!link.openTerminal(toApp, bound.handle, openedPayload).ok) {
      throw new Error('expected the binding to confirm');
    }
    expect(link.binding(2)?.state).toBe('OPEN');

    link.terminate('terminal-protocol', { lifecycleToken: link.lifecycleToken() });

    // §4.1: a terminated generation exposes no channel state at all.
    expect(link.binding(2)).toBeNull();
    expect(link.bindingForSid('s-1')).toBeNull();
    expect(link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: ATTACHMENT, sid: 's-2', nodeId: 'node-1' }))
      .toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(link.openTerminal(toApp, bound.handle, openedPayload))
      .toEqual({ ok: false, code: 'sync-state-invalid' });

    // I13: the handle retained through the termination is dead, permanently.
    expect(bound.handle.isCurrent()).toBe(false);
    expect(bound.handle.state()).toBe('CLOSED');
    expect(bound.handle.channel()).toBeNull();
    expect(bound.handle.ch).toBe(2);
  });

  it('never lets a retained handle of an obsolete generation become valid again', () => {
    const link = openLink('node');
    const bound = link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: ATTACHMENT, sid: 's-1', nodeId: 'node-1' });
    if (!bound.ok) throw new Error(`expected a binding: ${bound.code}`);
    const toApp = link.issueCapability({ purpose: 'terminal', direction: 'node-to-app' });
    if (!link.openTerminal(toApp, bound.handle, openedPayload).ok) {
      throw new Error('expected the binding to confirm');
    }

    // §7.5: a reconnect installs a fresh generation and a fresh table.
    link.beginGeneration(2, link.lifecycleToken());
    activateTrunkLink(link);
    expect(link.binding(2)).toBeNull();
    expect(bound.handle.isCurrent()).toBe(false);
    expect(bound.handle.state()).toBe('CLOSED');
    expect(bound.handle.channel()).toBeNull();

    // The same session opening again is a new binding, never the old one.
    const again = link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: ATTACHMENT, sid: 's-1', nodeId: 'node-1' });
    if (!again.ok) throw new Error(`expected a fresh binding: ${again.code}`);
    expect(again.handle).not.toBe(bound.handle);
    expect(again.handle.generation).toBe(2);
    expect(again.channel).toMatchObject({ ch: 2, state: 'PENDING', generation: 2 });

    // I13: an operational entry refuses the retired handle while the current
    // table is untouched by the attempt.
    const current = link.issueCapability({ purpose: 'terminal', direction: 'node-to-app' });
    expect(link.openTerminal(current, bound.handle, openedPayload))
      .toEqual({ ok: false, code: 'terminal-unauthorized' });
    expect(link.binding(2)?.state).toBe('PENDING');
    expect(link.openTerminal(current, again.handle, openedPayload).ok).toBe(true);
    expect(bound.handle.state()).toBe('CLOSED');
  });
});

describe('RM-C terminal role directions (§7.2)', () => {
  it('emits term.opened only from the node role and term.open only from the app role', () => {
    const node = openLink('node');
    const nodeBound = node.bindTerminal(node.issueCapability({ purpose: 'terminal', direction: node.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: ATTACHMENT, sid: 's-1', nodeId: 'node-1' });
    if (!nodeBound.ok) throw new Error(`expected a binding: ${nodeBound.code}`);
    // §7.2: the re-open travels app→node, so a node never emits it, bound or not.
    const nodeToApp = node.issueCapability({ purpose: 'terminal', direction: 'node-to-app' });
    expect(node.reopenTerminal(nodeToApp, nodeBound.handle, {
      mode: 'observe', afterSeq: 0, receivedSegBytes: 0, cols: 80, rows: 24,
    })).toEqual({ ok: false, code: 'terminal-unauthorized' });

    const app = openLink('app');
    const appBound = app.bindTerminal(app.issueCapability({ purpose: 'terminal', direction: app.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: ATTACHMENT, sid: 's-1', nodeId: 'node-1' });
    if (!appBound.ok) throw new Error(`expected a binding: ${appBound.code}`);
    // §7.2: term.opened is node→app, so an app role never emits it either.
    const appToNode = app.issueCapability({ purpose: 'terminal', direction: 'app-to-node' });
    expect(app.openTerminal(appToNode, appBound.handle, openedPayload))
      .toEqual({ ok: false, code: 'terminal-unauthorized' });
    expect(app.binding(2)?.state).toBe('PENDING');
  });
});
