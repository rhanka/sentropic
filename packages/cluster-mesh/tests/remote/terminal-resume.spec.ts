// RM-C rebuild Lot C — app-role re-open and resume translation
// (DESIGN-state-model.md §1.3, §4.1, §7; SPEC_EVOL_REMOTE_FASTLANE.md §7.1,
// §7.2, §7.5): a browser resume becomes `term.open` (+ `term.in.sync` when it
// carries an epoch) on a fresh connection-local binding, never a resurrected one.
import { describe, expect, it } from 'vitest';
import {
  type TrunkLinkOwner,
  type TrunkLinkTerminalResume,
} from '../../src/trunk/link.js';
import { createTrunkTestLink } from './link-testkit.js';
import { activateTrunkApp, TRUNK_TEST_ATTACHMENT } from './link-testkit.js';

const ATTACHMENT = TRUNK_TEST_ATTACHMENT;

/** An activated app-role link (§7.2): the requester side of the trunk hop. */
const openAppLink = (): TrunkLinkOwner => {
  const link = createTrunkTestLink({
    attachment: ATTACHMENT, authorizedNodes: ['node-1', 'node-2'], role: 'app',
  });
  activateTrunkApp(link);
  return link;
};

const reopenPayload = {
  mode: 'observe' as const, afterSeq: 0, receivedSegBytes: 0, cols: 80, rows: 24,
};

/** A browser resume plus the app-side trunk mapping (§7.2, §7.5). */
const resumeInput = (overrides: Partial<TrunkLinkTerminalResume> = {}): TrunkLinkTerminalResume => ({
  sid: 's-1',
  nodeId: 'node-1',
  ch: 2,
  mode: 'observe',
  afterSeq: 0,
  receivedSegBytes: 0,
  cols: 80,
  rows: 24,
  epoch: null,
  lastAckedInSeq: 0,
  generation: 9,
  incarnation: 3,
  ...overrides,
});

describe('RM-C app-role term.open re-open (§7.5)', () => {
  it('re-opens a bound channel with the prescribed term.open and never with resume', () => {
    const link = openAppLink();
    const bound = link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: ATTACHMENT, sid: 's-1', nodeId: 'node-1' });
    if (!bound.ok) throw new Error(`expected a binding: ${bound.code}`);
    const toNode = link.issueCapability({ purpose: 'terminal', direction: 'app-to-node' });
    const before = link.snapshot().sequences['app-to-node'];

    const reopened = link.reopenTerminal(toNode, bound.handle, {
      mode: 'observe', afterSeq: 40, receivedSegBytes: 12, cols: 120, rows: 40,
    });
    if (!reopened.ok) throw new Error(`expected a dispatch: ${reopened.code}`);
    // §7.2: term.open carries the binding's channel; §7.5 sends the tracked pair.
    expect(reopened.record).toMatchObject({
      v: 1, t: 'term.open', ch: 2, s: before, sid: 's-1', mode: 'observe',
      afterSeq: 40, receivedSegBytes: 12, cols: 120, rows: 40,
    });
    // §7.2: `resume` stays browser→app; the trunk never emits one.
    expect(reopened.record.t).not.toBe('resume');
    expect(reopened.record.nodeId).toBeUndefined();
    expect(reopened.channel).toMatchObject({ ch: 2, sid: 's-1', state: 'PENDING' });
    expect(reopened.channel).toMatchObject({ afterSeq: 40, receivedSegBytes: 12 });
    expect(bound.handle.channel()).toEqual(reopened.channel);
    expect(link.snapshot().sequences['app-to-node']).toBe(before + 1);
    // The payload never selects a channel: the binding does.
    expect(link.reopenTerminal(toNode, bound.handle, { ...reopenPayload, ch: 3 }))
      .toEqual({ ok: false, code: 'terminal-channel-mismatch' });
    expect(link.snapshot().sequences['app-to-node']).toBe(before + 1);
  });
});

describe('RM-C browser resume translation (§7.2, §7.5)', () => {
  it('refuses to reuse an ordinary terminal binding for a browser resume', () => {
    const link = openAppLink();
    const cap = link.issueCapability({ purpose: 'terminal', direction: 'app-to-node' });
    const bound = link.bindTerminal(cap, { attachment: ATTACHMENT, sid: 's-1', nodeId: 'node-1' });
    if (!bound.ok) throw new Error(`expected a binding: ${bound.code}`);
    const before = link.snapshot();

    expect(link.translateResume(cap, resumeInput())).toEqual({ ok: false, code: 'terminal-channel-mismatch' });
    expect(bound.handle.channel()).toEqual(bound.channel);
    expect(link.snapshot()).toEqual(before);
  });

  it.each([{ epoch: null, generation: 0 }, { epoch: 5, incarnation: 0 }])(
    'refuses malformed recovery identity %o before binding or emitting',
    (fields) => {
      const link = openAppLink();
      const cap = link.issueCapability({ purpose: 'terminal', direction: 'app-to-node' });
      const before = link.snapshot();

      expect(link.translateResume(cap, resumeInput(fields))).toEqual({ ok: false, code: 'trunk_schema_bad_field' });
      expect(link.binding(2)).toBeNull();
      expect(link.snapshot()).toEqual(before);
    },
  );

  it('translates a resume into a fresh binding, a term.open and a term.in.sync', () => {
    const link = openAppLink();
    const first = link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: ATTACHMENT, sid: 's-1', nodeId: 'node-1' });
    if (!first.ok) throw new Error(`expected a binding: ${first.code}`);
    const toNode = link.issueCapability({ purpose: 'terminal', direction: 'app-to-node' });
    if (!link.reopenTerminal(toNode, first.handle, reopenPayload).ok) {
      throw new Error('expected the first re-open to dispatch');
    }

    // §7.5: a reconnect installs a fresh generation, so the app re-opens on a new binding.
    link.beginGeneration(2, link.lifecycleToken());
    activateTrunkApp(link);
    expect(first.handle.isCurrent()).toBe(false);
    expect(link.binding(2)).toBeNull();

    const toNode2 = link.issueCapability({ purpose: 'terminal', direction: 'app-to-node' });
    const before = link.snapshot().sequences['app-to-node'];
    const translated = link.translateResume(toNode2, resumeInput({
      mode: 'control', afterSeq: 128, cols: 100, rows: 30, epoch: 5, lastAckedInSeq: 42,
    }));
    if (!translated.ok) throw new Error(`expected a translation: ${translated.code}`);
    // §7.2: the browser resume becomes term.open plus term.in.sync on one
    // channel, in that order, on consecutive slots.
    expect(translated.records.map((record) => record.t)).toEqual(['term.open', 'term.in.sync']);
    expect(translated.records[0]).toMatchObject({
      v: 1, t: 'term.open', ch: 2, s: before, sid: 's-1', mode: 'control',
      afterSeq: 128, receivedSegBytes: 0, cols: 100, rows: 30,
    });
    expect(translated.records[1]).toMatchObject({
      v: 1, t: 'term.in.sync', ch: 2, s: before + 1, sid: 's-1',
      generation: 9, incarnation: 3, epoch: 5, lastAckedInSeq: 42,
    });
    expect(link.snapshot().sequences['app-to-node']).toBe(before + 2);
    // §4.1: resume creates a new connection-local binding, mode resume.
    expect(translated.channel).toMatchObject({
      ch: 2, sid: 's-1', nodeId: 'node-1', mode: 'resume', state: 'PENDING', generation: 2,
    });
    expect(translated.handle.generation).toBe(2);
    expect(translated.handle.isCurrent()).toBe(true);

    const sibling = link.issueCapability({ purpose: 'terminal', direction: 'app-to-node' });
    expect(link.translateResume(sibling, resumeInput({ epoch: 5 })))
      .toEqual({ ok: false, code: 'terminal-channel-mismatch' });
    expect(link.snapshot().sequences['app-to-node']).toBe(before + 2);

    // Same generation, session and channel: the translation continues the
    // current binding instead of minting a second one.
    const again = link.translateResume(toNode2, resumeInput({
      mode: 'control', afterSeq: 130, epoch: 5, lastAckedInSeq: 44,
    }));
    if (!again.ok) throw new Error(`expected the same binding: ${again.code}`);
    expect(again.handle).toBe(translated.handle);
    expect(link.binding(2)?.sid).toBe('s-1');
    expect(link.binding(3)).toBeNull();
  });

  it('forwards no term.in.sync for an observer resume and consumes no slot when refused', () => {
    const link = openAppLink();
    const toNode = link.issueCapability({ purpose: 'terminal', direction: 'app-to-node' });
    const observer = link.translateResume(toNode, resumeInput({ afterSeq: 7 }));
    if (!observer.ok) throw new Error(`expected a translation: ${observer.code}`);
    // §7.2: an observer carries no epoch, so no input log crosses the trunk.
    expect(observer.records.map((record) => record.t)).toEqual(['term.open']);
    expect(observer.channel).toMatchObject({ ch: 2, mode: 'resume', state: 'PENDING' });

    const before = link.snapshot().sequences['app-to-node'];
    // §7.2: epoch null with a non-zero lastAckedInSeq is a schema violation.
    expect(link.translateResume(toNode, resumeInput({ sid: 's-2', ch: 3, lastAckedInSeq: 7 })))
      .toEqual({ ok: false, code: 'trunk_schema_bad_field' });
    // §3.3: a refused local translation consumes no `s` and binds nothing.
    expect(link.snapshot().sequences['app-to-node']).toBe(before);
    expect(link.binding(3)).toBeNull();
    expect(link.translateResume(toNode, resumeInput({ sid: 's-2', ch: 3, nodeId: 'node-9' })))
      .toEqual({ ok: false, code: 'terminal-node-mismatch' });
    expect(link.binding(3)).toBeNull();
    // §7.1: channel 1 is the catalogue, never a terminal.
    expect(link.translateResume(toNode, resumeInput({ sid: 's-2', ch: 1 })))
      .toEqual({ ok: false, code: 'terminal-channel-invalid' });
    expect(link.snapshot().sequences['app-to-node']).toBe(before);
  });
});
