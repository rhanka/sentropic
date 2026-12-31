import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createLeaseDeadlineClock } from '../../../src/workstation/local/h2a/runtime/remote-agent/lease-deadline.js';
import { createTerminalInput, type TerminalControlPort } from '../../../src/workstation/local/h2a/runtime/remote-agent/terminal-input.js';
import { attachmentShare } from '../../../src/workstation/local/h2a/runtime/remote-agent/file-store.js';
import { createTypingGuard, type TypingState } from '../../../src/workstation/local/h2a/runtime/remote-agent/typing-guard.js';
import { binding, filesFixture, kept, pdf, pieces } from './session-files-fixture.js';

async function control(tool: 'claude' | 'codex') {
  const files = filesFixture();
  const { sid, generation, incarnation } = binding;
  const now = Date.now();
  const leaseExpiresAtMs = now + 60_000;
  const deadlineClock = createLeaseDeadlineClock({
    bootNow: Date.now, wallNow: Date.now, monoNow: Date.now,
    readyServerTimeMs: now, bootWhenAuthWasSentMs: now, monoWhenAuthWasSentMs: now,
    qualifiedClock: { bootTimeMs: now, utcMs: now, utcErrorBoundMs: 1 },
  });
  const write = vi.fn();
  const native = { id: sid, generation, incarnation, latestSeq: 1, status: 'running', controlled: true,
    holderKind: 'remote' as const, controllerEpoch: 1, stopSignal: null, exit: null };
  const port: TerminalControlPort = {
    state: async () => native,
    async acquire(id, controllerId) {
      return { granted: true, lease: { id, controllerId, role: 'controller', generation, incarnation, epoch: 1 } };
    },
    release: async () => native, close: vi.fn(), write, resize: vi.fn(), stopIfIncarnation: vi.fn(),
  };
  let typing: TypingState = { last: '' };
  let shared = true;
  const frames: Record<string, unknown>[] = [];
  const audit = vi.fn();
  const input = createTerminalInput({
    root: files.runtime, scope: 'test-attachments', env: {}, isKilled: () => false, deadlineClock,
    fileStore: files.store, onAudit: audit, connectControlPort: async () => port, runnerAuthority: () => ({ allowed: true }),
    typingGuard: createTypingGuard({ agreed: () => tool, state: async () => typing }),
    withShareAllowed: (_sid, dispatch) => {
      if (!shared) return { allowed: false, reason: 'excluded' };
      dispatch(); return { allowed: true };
    },
    withLiveChatAllowed: (_sid, _revision, dispatch, cli) => {
      if (!shared || cli !== tool) return { allowed: false, reason: 'excluded' };
      dispatch(); return { allowed: true };
    },
  });
  onTestFinished(() => input.dispose());
  input.attachChannel({
    ...binding, cliHost: tool, ch: 2, nativeId: sid, socketPath: 'synthetic', outputBoundary: () => 1,
    ctx: { ch: 2, linkGeneration: 1, authorized: async () => true, sendMeasured: () => 0,
      availableOutput: vi.fn(), trySendOutput: vi.fn(), close: vi.fn(),
      sendControl: record => { frames.push(record); return true; } },
  });
  const base = { ...binding, v: 1, s: 1, ch: 2 } as const;
  const tick = () => new Promise<void>(resolve => setImmediate(resolve));
  input.onRecord(2, { ...base, t: 'term.ctl', action: 'acquire', leaseExpiresAtMs });
  await tick();
  expect(input.heldLeaseCount()).toBe(1);
  let inSeq = 0;
  async function send(text: string, ids?: string[]) {
    input.onRecord(2, {
      ...base, t: 'term.in', inSeq: ++inSeq, ackThrough: inSeq - 1, origin: 'user', chat: true,
      dataB64: Buffer.from(text).toString('base64'), files: ids,
    });
    await tick();
    return frames.at(-1);
  }
  return { ...files, input, send, write, audit, native, leaseExpiresAtMs,
    state: (next: TypingState) => { typing = next; }, withdraw: () => { shared = false; } };
}

it.each(['claude', 'codex'] as const)('types one attached message and one Return in %s across repeated taps', async tool => {
  const { directory, upload, send, write, state, audit } = await control(tool);
  const first = kept(upload(pdf, 'one.pdf', 'first'));
  const second = kept(upload(pdf, 'two.pdf', 'second'));
  const ids = [first.file, second.file];
  const fileRoot = join(directory.root, attachmentShare(binding.shareRevision));
  const at = tool === 'claude' ? '@' : '';
  const line = 'Read these (attached: ' + at + join(fileRoot, first.file, first.name) +
    ' ' + at + join(fileRoot, second.file, second.name) + ' )';
  expect(await send('Read these', ids)).toMatchObject({ result: 'applied' });
  expect(await send('Read these', ids)).toMatchObject({ result: 'applied' });
  expect(await send('\r')).toMatchObject({ result: 'applied' });
  state({ refused: 'session-busy' });
  expect(await send('Read these', ids)).toMatchObject({ result: 'applied' });
  expect(await send('\r')).toMatchObject({ result: 'applied' });
  expect(write.mock.calls.map(([, text]) => text)).toEqual([line, '\r']);
  expect(JSON.stringify(audit.mock.calls)).not.toContain('one.pdf');
});

it('refuses an attachment when the session is waiting or its identifier is gone', async () => {
  const { upload, state, send, write } = await control('claude');
  const file = kept(upload(pdf)).file;
  state({ refused: 'question-open' });
  expect(await send('read', [file])).toMatchObject({ result: 'refused', reason: 'question-open' });
  expect(await send('\r')).toMatchObject({ result: 'refused' });
  state({ last: '' });
  expect(await send('read', ['x'.repeat(22)])).toMatchObject({ result: 'refused', reason: 'file-gone' });
  expect(write).not.toHaveBeenCalled();
});

it('preserves the Codex single-line typing guard for attachment messages', async () => {
  const { upload, send, write } = await control('codex');
  const file = kept(upload(pdf)).file;
  expect(await send('first\nsecond', [file])).toMatchObject({ result: 'refused', reason: 'text-not-plain' });
  expect(await send('\r')).toMatchObject({ result: 'refused' });
  expect(write).not.toHaveBeenCalled();
});

it.each(['control', 'share'] as const)('refuses the final upload piece after losing %s', async lost => {
  const { input, native, leaseExpiresAtMs, receive, withdraw, write } = await control('codex');
  const [first, last] = pieces(Buffer.alloc(4097, 97), 'sample.txt');
  const request = { sid: binding.sid, epoch: 1, grantExpiresAtMs: leaseExpiresAtMs, operation: 'sx.input', fileTool: 'codex' } as const;
  expect(await input.withChatLease(2, request, () => { expect(receive(first!)).toMatchObject({ kind: 'got' }); })).toBe(true);
  if (lost === 'control') native.controllerEpoch++;
  else withdraw();
  const finish = vi.fn(() => receive(last!));
  expect(await input.withChatLease(2, request, finish)).toBe(false);
  expect(finish).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
});
