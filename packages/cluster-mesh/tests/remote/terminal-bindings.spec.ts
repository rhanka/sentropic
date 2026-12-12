// RM-C rebuild Lot C — one terminal channel table per hop generation
// (DESIGN-state-model.md §4.1, I12; SPEC_EVOL_REMOTE_FASTLANE.md §7.1, §7.2):
// reachable only through bindTerminal, channel identity is the primary
// lookup, and a sid alone never authorizes an operation.
import { describe, expect, it } from 'vitest';
import type { TrunkAttachmentScope } from '../../src/trunk/catalogue.js';
import { type TrunkLinkOwner, type TrunkLinkRole } from '../../src/trunk/link.js';
import { createTrunkTestLink } from './link-testkit.js';
import { activateTrunkApp, activateTrunkLink, TRUNK_TEST_ATTACHMENT } from './link-testkit.js';

const ATTACHMENT = TRUNK_TEST_ATTACHMENT;
const FOREIGN: TrunkAttachmentScope = { meshId: 'remote-prod', tenantId: 'tenant-b', enrolmentRef: 'er-b' };
const asMode = (mode: string): 'open' | 'resume' => mode as 'open' | 'resume';

/** An activated link of one role (§7.2): the only source of a channel table. */
const openLink = (
  role: TrunkLinkRole,
  nodes: readonly string[] = ['node-1', 'node-2'],
): TrunkLinkOwner => {
  const link = createTrunkTestLink({ attachment: ATTACHMENT, authorizedNodes: [...nodes], role });
  if (role === 'node') activateTrunkLink(link);
  else activateTrunkApp(link);
  return link;
};

/** §7.2 term.opened: the host identity and state, never the channel. */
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

describe('RM-C terminal channel uniqueness (I12)', () => {
  it('refuses a second binding on one channel across independently obtained handles', () => {
    const link = openLink('node');
    const first = link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: ATTACHMENT, sid: 's-1', nodeId: 'node-1' });
    if (!first.ok) throw new Error(`expected a binding: ${first.code}`);
    // §4.1: the requester allocates and the binding stays PENDING until
    // term.opened confirms that same channel.
    expect(first.channel).toMatchObject({
      sid: 's-1', nodeId: 'node-1', ch: 2, mode: 'open', state: 'PENDING',
    });
    expect(first.handle).toMatchObject({ ch: 2, sid: 's-1', nodeId: 'node-1', generation: 1 });
    expect(first.handle.isCurrent()).toBe(true);

    // A second session never lands on the channel another one holds.
    expect(link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: ATTACHMENT, sid: 's-2', nodeId: 'node-1' }))
      .toEqual({ ok: false, code: 'terminal-channel-mismatch' });
    const second = link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: ATTACHMENT, sid: 's-2', nodeId: 'node-1', ch: 3 });
    if (!second.ok) throw new Error(`expected a binding: ${second.code}`);
    expect(second.handle).not.toBe(first.handle);

    // §4.1: channel identity is the primary lookup; a sid alone authorizes
    // nothing and a free channel names no terminal at all.
    expect(link.binding(2)?.sid).toBe('s-1');
    expect(link.binding(3)?.sid).toBe('s-2');
    expect(link.binding(4)).toBeNull();
    expect(link.bindingForSid('s-2')?.ch).toBe(3);

    // Re-allocating the same session and channel continues that binding
    // instead of minting a second one.
    const again = link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: ATTACHMENT, sid: 's-1', nodeId: 'node-1', ch: 2 });
    if (!again.ok) throw new Error(`expected the same binding: ${again.code}`);
    expect(again.handle).toBe(first.handle);
    expect(link.binding(2)?.sid).toBe('s-1');
    expect(link.binding(3)?.sid).toBe('s-2');
  });

  it('refuses a binding whose attachment, node, session, mode or channel does not match', () => {
    const link = openLink('node');
    expect(link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: FOREIGN, sid: 's-1', nodeId: 'node-1' }))
      .toEqual({ ok: false, code: 'terminal-cross-attachment' });
    expect(link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: ATTACHMENT, sid: 's-1', nodeId: 'node-9' }))
      .toEqual({ ok: false, code: 'terminal-node-mismatch' });
    expect(link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: ATTACHMENT, sid: '', nodeId: 'node-1' }))
      .toEqual({ ok: false, code: 'terminal-channel-invalid' });
    // §7.1: channels 0 and 1 are fixed and pre-allocated; only ch >= 2 names
    // a terminal channel.
    expect(link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: ATTACHMENT, sid: 's-1', nodeId: 'node-1', ch: 0 }))
      .toEqual({ ok: false, code: 'terminal-channel-invalid' });
    expect(link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: ATTACHMENT, sid: 's-1', nodeId: 'node-1', ch: 1 }))
      .toEqual({ ok: false, code: 'terminal-channel-invalid' });
    expect(link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), {
      attachment: ATTACHMENT, sid: 's-1', nodeId: 'node-1', mode: asMode('observe'),
    })).toEqual({ ok: false, code: 'terminal-channel-invalid' });
    // §7.5: the recovery pair is bounded — never negative, never a segment
    // prefix beyond one chunk.
    expect(link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), {
      attachment: ATTACHMENT, sid: 's-1', nodeId: 'node-1', mode: 'resume', afterSeq: -1,
    })).toEqual({ ok: false, code: 'terminal-channel-invalid' });
    expect(link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), {
      attachment: ATTACHMENT, sid: 's-1', nodeId: 'node-1', mode: 'resume', receivedSegBytes: 20000,
    })).toEqual({ ok: false, code: 'terminal-channel-invalid' });
    expect(link.binding(2)).toBeNull();

    // One sid keeps one binding: another node or channel is a mismatch,
    // never a silent rebind.
    const bound = link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: ATTACHMENT, sid: 's-1', nodeId: 'node-1' });
    if (!bound.ok) throw new Error(`expected a binding: ${bound.code}`);
    expect(link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: ATTACHMENT, sid: 's-1', nodeId: 'node-2' }))
      .toEqual({ ok: false, code: 'terminal-channel-mismatch' });
    expect(link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: ATTACHMENT, sid: 's-1', nodeId: 'node-1', ch: 5 }))
      .toEqual({ ok: false, code: 'terminal-channel-mismatch' });
    expect(link.binding(2)).toMatchObject({ sid: 's-1', nodeId: 'node-1', ch: 2 });
    expect(link.binding(5)).toBeNull();
  });
});

describe('RM-C terminal confirmation (term.opened)', () => {
  it('confirms a pending allocation and never allocates a channel of its own', () => {
    const link = openLink('node');
    const bound = link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: ATTACHMENT, sid: 's-1', nodeId: 'node-1' });
    if (!bound.ok) throw new Error(`expected a binding: ${bound.code}`);
    const toApp = link.issueCapability({ purpose: 'terminal', direction: 'node-to-app' });
    expect(link.binding(2)?.state).toBe('PENDING');

    const opened = link.openTerminal(toApp, bound.handle, openedPayload);
    if (!opened.ok) throw new Error(`expected a dispatch: ${opened.code}`);
    expect(opened.record).toMatchObject({
      v: 1, t: 'term.opened', ch: 2, sid: 's-1', generation: 4, incarnation: 7, latestSeq: 12,
    });
    // §4.1: the host generation and incarnation are binding fields of their
    // own, never the channel identity.
    expect(opened.channel).toMatchObject({
      ch: 2, sid: 's-1', state: 'OPEN', hostGeneration: 4, incarnation: 7,
    });
    expect(link.binding(2)?.state).toBe('OPEN');

    // The same host identity confirms again without allocating anything new.
    expect(link.openTerminal(toApp, bound.handle, openedPayload).ok).toBe(true);
    expect(link.binding(2)?.state).toBe('OPEN');
    // A different host generation is a mismatch, not a rebind.
    expect(link.openTerminal(toApp, bound.handle, { ...openedPayload, incarnation: 8 }))
      .toEqual({ ok: false, code: 'terminal-channel-mismatch' });
    // The payload never selects another channel or session: the binding does.
    expect(link.openTerminal(toApp, bound.handle, { ...openedPayload, ch: 3 }))
      .toEqual({ ok: false, code: 'terminal-channel-mismatch' });
    expect(link.openTerminal(toApp, bound.handle, { ...openedPayload, sid: 's-2' }))
      .toEqual({ ok: false, code: 'terminal-unauthorized' });
    expect(link.openTerminal(toApp, bound.handle, { ...openedPayload, nodeId: 'node-2' }))
      .toEqual({ ok: false, code: 'terminal-node-mismatch' });
    expect(link.binding(3)).toBeNull();
  });
});

describe('RM-C terminal identity across a live and a reallocated channel (I12–I14)', () => {
  it('refuses a conflicting allocation while open and every use of a retired handle', () => {
    const link = openLink('node');
    const first = link.bindTerminal(
      link.issueCapability({ purpose: 'terminal', direction: 'node-to-app' }),
      { attachment: ATTACHMENT, sid: 's-1', nodeId: 'node-1' },
    );
    if (!first.ok) throw new Error(`expected a binding: ${first.code}`);
    const toApp = link.issueCapability({ purpose: 'terminal', direction: 'node-to-app' });
    expect(link.openTerminal(toApp, first.handle, openedPayload)).toMatchObject({ ok: true });
    expect(link.binding(2)).toMatchObject({ sid: 's-1', state: 'OPEN' });
    expect(link.creditLedger(2, 'node-to-app')).not.toBeNull();

    // §4.1/I12: an independently obtained capability cannot take the channel
    // another session holds while that binding is OPEN, and the refusal
    // rewrites neither the binding nor its ledger.
    expect(link.bindTerminal(
      link.issueCapability({ purpose: 'terminal', direction: 'node-to-app' }),
      { attachment: ATTACHMENT, sid: 's-2', nodeId: 'node-1' },
    )).toEqual({ ok: false, code: 'terminal-channel-mismatch' });
    expect(link.binding(2)).toMatchObject({ sid: 's-1', state: 'OPEN', incarnation: 7 });
    expect(link.bindingForSid('s-2')).toBeNull();
    expect(link.creditLedger(2, 'node-to-app')).not.toBeNull();

    // §4.2/I13: closing retires the handle — no operational entry accepts it.
    expect(link.closeTerminal(toApp, first.handle)).toMatchObject({ ok: true, ch: 2 });
    expect(link.binding(2)).toBeNull();
    expect(link.creditLedger(2, 'node-to-app')).toBeNull();
    expect(first.handle.isCurrent()).toBe(false);
    expect(first.handle.channel()).toBeNull();
    for (const use of [
      () => link.openTerminal(toApp, first.handle, openedPayload),
      () => link.closeTerminal(toApp, first.handle),
    ]) {
      expect(use()).toEqual({ ok: false, code: 'terminal-unauthorized' });
    }

    // §4.1: the channel is free again, and its new allocation is a new
    // identity — the retired handle never becomes current, on any channel.
    const second = link.bindTerminal(
      link.issueCapability({ purpose: 'terminal', direction: 'node-to-app' }),
      { attachment: ATTACHMENT, sid: 's-3', nodeId: 'node-1' },
    );
    if (!second.ok) throw new Error(`expected a reallocation: ${second.code}`);
    expect(second.handle).not.toBe(first.handle);
    expect(second.handle.isCurrent()).toBe(true);
    expect(second.handle.state()).toBe('PENDING');
    expect(first.handle.isCurrent()).toBe(false);
    expect(link.binding(2)).toMatchObject({ sid: 's-3', state: 'PENDING' });
    expect(link.closeTerminal(toApp, first.handle))
      .toEqual({ ok: false, code: 'terminal-unauthorized' });
    expect(link.bindingForSid('s-1')).toBeNull();
  });
});
