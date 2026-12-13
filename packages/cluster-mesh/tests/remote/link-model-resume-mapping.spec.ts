// RM-C Lot F (REVIEW-f2 N2-2, I12–I14) — the deterministic app-side mapping
// regression the retired seeded spec carried, re-driven against the
// independent model: one session stays on one channel, a conflicting
// translation and a conflicting allocation are refused without touching the
// live mapping, a reallocation returns a distinct handle, and a close or a
// generation replacement retires the mapping for good.
import { describe, expect, it } from 'vitest';
import type { TrunkLinkOwner } from '../../src/trunk/link.js';
import { TRUNK_TEST_ATTACHMENT, createTrunkTestLink, terminalCapFor } from './link-testkit.js';
import {
  appHandshakeSteps, assertTraceInvariants, createTraceModel, queueTraceEmission,
  reconnectTraceGeneration, runTraceSteps, termOpenRecord, type TraceModel,
} from './link-trace-model.js';

const NODE = 'node-1';
const resumeInput = (ch: number, epoch: number | null): Parameters<TrunkLinkOwner['translateResume']>[1] => ({
  sid: `sess-${ch}`, nodeId: NODE, ch, mode: 'observe', afterSeq: 0, receivedSegBytes: 0,
  cols: 80, rows: 24, epoch, lastAckedInSeq: 0, generation: 1, incarnation: 1,
});

const activatedApp = (since: number) => {
  const clock = { t: since };
  const authority = { revision: 0 };
  const link = createTrunkTestLink({
    attachment: TRUNK_TEST_ATTACHMENT, authorizedNodes: [NODE, 'node-2'], role: 'app',
    now: () => clock.t, deadlineMs: 15_000, currentAuthorityRevision: () => authority.revision,
  });
  const model: TraceModel = createTraceModel(link, 'app');
  const run = (fn: () => void): void => {
    model.clock = clock.t;
    fn();
    assertTraceInvariants(model);
    clock.t += 20;
  };
  runTraceSteps(model, appHandshakeSteps(model, authority), run);
  return { model, authority, run, link };
};

const resume = (model: TraceModel, run: (fn: () => void) => void, ch: number): void => run(() => {
  const input = resumeInput(ch, null);
  const translated = model.link.translateResume(terminalCapFor(model.link), input);
  if (!translated.ok) throw new Error(`expected a translation: ${translated.code}`);
  const expected = termOpenRecord(ch, model.emitted, input.sid, input);
  expect(translated.records).toEqual([expected]);
  queueTraceEmission(model, expected);
  model.allocations.set(ch, {
    ch, sid: `sess-${ch}`, nodeId: NODE, state: 'PENDING', handle: translated.handle,
  });
});

describe('RM-C Lot F app-side terminal mapping (I12–I14)', () => {
  it('keeps one session on one channel and refuses a conflicting translation or allocation', () => {
    const { model, run, link } = activatedApp(8_000_000);
    resume(model, run, 2);
    expect(link.bindingForSid('sess-2')?.ch).toBe(2);

    // I8/I12 — a second session cannot claim the channel, and the refusal
    // spends no `s`, rewrites no binding and opens no ledger of its own.
    run(() => {
      expect(link.translateResume(terminalCapFor(link), { ...resumeInput(2, null), sid: 'sess-9' }))
        .toEqual({ ok: false, code: 'terminal-channel-mismatch' });
      expect(link.snapshot().sequences['app-to-node']).toBe(model.emitted);
      expect(link.bindTerminal(terminalCapFor(link), {
        attachment: TRUNK_TEST_ATTACHMENT, sid: 'sess-9', nodeId: NODE, ch: 2,
      })).toEqual({ ok: false, code: 'terminal-channel-mismatch' });
      expect(link.snapshot().sequences['app-to-node']).toBe(model.emitted);
    });
    expect(link.binding(2)).toMatchObject({ sid: 'sess-2', state: 'PENDING' });
    expect(link.bindingForSid('sess-9')).toBeNull();
  });

  it('retires the mapping with its close and its generation, never reviving a retained handle', () => {
    const { model, authority, run, link } = activatedApp(9_000_000);
    resume(model, run, 2);
    const first = model.allocations.get(2);
    if (first === undefined) throw new Error('expected the resume mapping');
    const staleCapability = terminalCapFor(link);

    // I13 — a closed binding destroys its handle and its ledger.
    run(() => {
      expect(link.closeTerminal(terminalCapFor(link), first.handle)).toMatchObject({ ok: true, ch: 2 });
      model.allocations.delete(2);
      model.retiredAllocations.push(first);
      model.credit.delete(2);
    });
    expect(link.binding(2)).toBeNull();
    expect(link.bindingForSid('sess-2')).toBeNull();
    expect(first.handle.isCurrent()).toBe(false);
    expect(first.handle.channel()).toBeNull();
    run(() => {
      expect(link.reopenTerminal(terminalCapFor(link), first.handle, {
        mode: 'observe', afterSeq: 0, receivedSegBytes: 0, cols: 80, rows: 24,
      })).toEqual({ ok: false, code: 'terminal-unauthorized' });
      expect(link.closeTerminal(terminalCapFor(link), first.handle))
        .toEqual({ ok: false, code: 'terminal-unauthorized' });
    });

    // I12 — the channel is free again, but the reallocation is a new identity.
    resume(model, run, 2);
    const again = model.allocations.get(2);
    if (again === undefined) throw new Error('expected the reallocation');
    expect(again.handle).not.toBe(first.handle);
    expect(first.handle.isCurrent()).toBe(false);
    expect(again.handle.state()).toBe('PENDING');

    // I5/I13 — a generation replacement retires the live mapping without a close.
    reconnectTraceGeneration(model);
    expect(again.handle.isCurrent()).toBe(false);
    expect(again.handle.channel()).toBeNull();
    expect(first.handle.isCurrent()).toBe(false);
    runTraceSteps(model, appHandshakeSteps(model, authority), run);
    expect(link.binding(2)).toBeNull();
    expect(link.bindingForSid('sess-2')).toBeNull();
    // The replaced generation's capability can never translate again.
    run(() => {
      expect(link.translateResume(staleCapability, resumeInput(2, null)))
        .toEqual({ ok: false, code: 'sync-state-invalid' });
    });
  });
});
