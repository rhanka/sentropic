import { expect, it } from 'vitest';
import type { StreamEvent } from '@sentropic/llm-mesh';
import { validateTrunkRecord, isSxRecord, trunkRecordJcsBytes, type SxEvent } from '../../src/trunk/index.js';

const base = { v: 1, sid: 'session', ch: 2, s: 1 } as const;
const event = <K extends SxEvent['kind']>(kind: K, data: unknown, turnId = 'assistant') => ({
  ...base, t: 'sx.event', producer: 'cli', cliSeq: 1, kind, payload: { turnId, sequence: 1, data },
});
const status = (status: string, metadata: unknown, turn = 'assistant') =>
  event('status', { status, metadata }, turn);

it('accepts sanitized llm-mesh data and preserves literal Unicode and whitespace', () => {
  const events = [
    { type: 'status', data: { status: 'started', metadata: {} } },
    { type: 'content_delta', data: { delta: '📝' } },
    { type: 'tool_call_start', data: { toolCallId: 'c', name: 'read', argumentsText: '' } },
    { type: 'tool_call_delta', data: { toolCallId: 'c', delta: '{}' } },
    { type: 'tool_call_result', data: { toolCallId: 'c', output: 'ok', isError: false } },
    { type: 'done', data: { finishReason: 'stop' } },
  ] as const satisfies readonly StreamEvent[];
  for (const { type, data } of events) expect(isSxRecord(event(type, data))).toBe(true);
  const input = { ...base, t: 'sx.input', inputId: '1-key', text: '  📝\n\té ' };
  expect(isSxRecord(input)).toBe(true);
  for (const text of [' ', '\n', 'echo\u001b', '\ud800']) expect(isSxRecord({ ...input, text })).toBe(false);
});

it('counts escaped UTF-8 in the event payload and the complete command', () => {
  const escaped = 'é🌐"\\\n';
  const delta = (delta: string) => event('content_delta', { delta });
  const input = (text: string) => ({ ...base, t: 'sx.input', inputId: '1-key', text });
  const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
  const full = escaped + 'x'.repeat(24576 - bytes(delta(escaped).payload));
  expect(bytes(delta(full).payload)).toBe(24576);
  expect(isSxRecord(delta(full))).toBe(true);
  expect(isSxRecord(delta(full + 'x'))).toBe(false);
  const command = escaped + 'x'.repeat(8192 - bytes(input(escaped)));
  expect(trunkRecordJcsBytes(input(command))).toHaveLength(8192);
  expect(isSxRecord(input(command))).toBe(true);
  expect(isSxRecord(input(command + 'x'))).toBe(false);
});

it('rejects excess depth, invalid identifiers, authority and raw provider fields', () => {
  const turn = event('content_delta', { delta: 'a' });
  let output: unknown = 'hidden';
  for (let i = 0; i < 12000; i++) output = { output };
  for (const candidate of [
    { ...turn, cliSeq: 0 }, { ...turn, cliSeq: 2 ** 53 }, { ...turn, sid: '' },
    { ...turn, producer: 'p'.repeat(17) }, { ...turn, constructor: 42 },
    { ...turn, payload: { ...turn.payload, sequence: 0 } },
    { ...turn, payload: { ...turn.payload, meter: {} } },
    { ...turn, kind: 'reasoning_delta' }, event('content_delta', { delta: 'a', metadata: {} }),
    event('tool_call_result', { toolCallId: 't', isError: false, output }),
    event('done', { finishReason: 'stop', usage: {} }), event('error', { code: 'raw' }),
    status('started', { controller: true }), status('user_message', { messageId: 'm'.repeat(65), text: 'x' }),
    status('gap', { liveBoundary: 3, reason: 'evicted' }),
    status('delivery', { requestId: 'r', inputId: 'i', disposition: 'applied', reason: 'ok' }, 'view:d'),
  ]) expect(isSxRecord(candidate)).toBe(false);
});

it('requires a byte count for a truncated preview and complete actionable detail', () => {
  const preview = (originalBytes: number) => event('content_delta', { delta: 'é', truncated: true, originalBytes });
  expect(isSxRecord(preview(3))).toBe(true);
  expect(isSxRecord(preview(2))).toBe(false);
  const approval = {
    displayId: 'a', toolCallId: 'c', toolName: 'read', argsDigest: 'a'.repeat(64),
    target: 'file', detail: 'read file', scope: 'session', expiresAt: 123,
  };
  const required = (extra: object) => status('approval_required', { ...approval, ...extra });
  expect(isSxRecord(required({}))).toBe(true);
  expect(isSxRecord(required({ requestId: 'r' }))).toBe(true);
  for (const patch of [{ requestId: '' }, { detail: '' }, { target: ' ' }, { argsDigest: 'A'.repeat(64) },
    { expiresAt: 0 }, { truncated: true }, { args: {} }]) expect(isSxRecord(required(patch))).toBe(false);
  expect(isSxRecord(status('approval_resolved', { displayId: 'a', outcome: 'allow' }))).toBe(false);
});

it('round-trips both directions and rejects every negative shared vector', async () => {
  const { sxWireVectors, isSxWatch, encodeTrunkFrame, decodeTrunkFrame, trunkRecordDirection } =
    await import('../../src/trunk/index.js');
  const { appToNode, nodeToApp, invalid } = sxWireVectors();
  for (const stream of [appToNode, nodeToApp]) {
    stream.forEach((frame, s) => {
      const decoded = decodeTrunkFrame(encodeTrunkFrame(frame));
      expect(decoded).toEqual(frame);
      expect(decoded.s).toBe(s);
      expect(trunkRecordDirection(frame.t)).toBe(stream === appToNode ? 'app-to-node' : 'node-to-app');
      expect(isSxWatch(decoded) || isSxRecord(decoded)).toBe(true);
    });
  }
  for (const bad of invalid) expect(isSxWatch(bad) || isSxRecord(bad)).toBe(false);
});

it('accepts the same three explicit decisions in the envelope, command and native resolution', () => {
  for (const decision of ['allow', 'deny', 'allow-once', 'allow-always', 'always', 'expired', 'cancelled']) {
    const command = { ...base, t: 'sx.permission', requestId: 'request', argsDigest: 'a'.repeat(64), decision };
    const accepted = decision === 'allow-once' || decision === 'allow-always' || decision === 'deny';
    expect(validateTrunkRecord(command).ok, decision).toBe(accepted);
    expect(isSxRecord(command), decision).toBe(accepted);
    expect(isSxRecord(status('approval_resolved', { displayId: 'a', outcome: decision })), decision)
      .toBe(accepted || decision === 'expired' || decision === 'cancelled');
  }
});
